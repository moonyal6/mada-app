import { rmSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type Page, type Request, type Route } from "playwright";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PNG_SIGNATURE, concat, ihdr, pngChunk, type Bytes } from "./logo-images";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, request, signIn, startServer, type Server, type TestDb } from "./pg/harness.mjs";

// T1–T9, T10 (its ledger part), T11, T12 and T14 of #270 (Printable session
// report with the clinic's identity), through `next start` and a real browser,
// written before the implementation, in a separate session, from the approved
// spec (v2). PR 270-0 ships them with no app code, so all of them are red on
// main by design, until 270a merges: there is no /report/[id] page, no print
// button on the report step and no print link in the patient file.
//
// One database, one `next start` and one browser serve the whole file. The
// fixture: c1 (seeded) with an owner and a therapist, clinic_zz9 with both
// too, and two more clinics that T8 and T10 put into their own subscription
// state. Each test makes its own patient and sessions, so none depends on
// another's rows.
//
// The browser (pg-signed-out-client's D10): playwright's bundled Chromium
// headless shell, else the installed Google Chrome, else the file fails. It is
// never skipped. `page.pdf()` (T12) needs a headless one, which both are.

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const SESSION_DATE = "2026-12-03";
const TIMEOUT = 150_000;

const C1 = "c1";
const C2 = "clinic_zz9";
const RO = "clinic_ro9";
const LIMITED = "clinic_lim9";

const CLINIC_NAME = "عيادة الندى للتأهيل";
const PHONE = "+966511111119";
const ADDRESS = "SNTL-address شارع الملك فهد";

const THERAPIST = "د. نور المختومة";
const SEAL_DATE = "٥ ديسمبر ٢٠٢٦";

// The spec's Arabic strings, byte for byte.
const TITLE = "تقرير الجلسة";
const NOT_FOUND = "الجلسة غير موجودة.";
const NOT_APPROVED = "التقرير غير معتمد بعد — اعتمده قبل الطباعة.";
const OPEN_REFUSED = "تعذّر فتح بيانات المريض الآن. حاول مرة أخرى بعد قليل.";
const PRINT_PAGE = "طباعة / حفظ PDF";
const PRINT_REPORT = "طباعة التقرير";
const SAVE_FAILED = "تعذّر حفظ الجلسة";

// The session screen's own strings.
const MANUAL_MODE = "نسخ ولصق يدوي";
const REVIEW_PASTED = "مراجعة التقرير الملصوق";
const SEAL = "اعتماد بختم الطبيب";
const UNSEAL = "إلغاء الاعتماد للتعديل";
const EDIT = "تحرير";

let db: TestDb;
let server: Server;
let browser: Browser;
let dataDir: string;

type Account = { cookie: string; token: string; staffId: string };
const accounts: Record<string, Account> = {};

/* ─── SQL ──────────────────────────────────────────────────────────────── */

let made = 0;
const next = () => ++made;

async function makePatient(clinic = C1, name = `مريض SNTL-patient-${next()}`): Promise<{ id: string; name: string }> {
  const id = `pRP${next()}`;
  await db.query(`INSERT INTO patients(id, name, "caseKey", "createdAt", clinic_id) VALUES ($1, $2, 'back', $3, $4)`, [
    id,
    name,
    CREATED_AT,
    clinic,
  ]);
  return { id, name };
}

type SessionFields = {
  clinic?: string;
  patientId: string;
  status?: "draft" | "final";
  step?: number;
  date?: string;
  report?: string;
  sealed?: boolean;
  sealDate?: string;
  therapistName?: string;
  staffId?: string | null;
  dx?: string;
  assessment?: string;
  dialogue?: string;
};

async function makeSession({
  clinic = C1,
  patientId,
  status = "draft",
  step = 2,
  date = SESSION_DATE,
  report = "",
  sealed = true,
  sealDate = SEAL_DATE,
  therapistName = THERAPIST,
  staffId = null,
  dx = "",
  assessment = "",
  dialogue = "",
}: SessionFields): Promise<{ id: string; token: string }> {
  const n = next();
  const id = `sRP${n}`;
  const token = `tok_rp_${n}`;
  await db.query(
    `INSERT INTO sessions(id, "patientId", status, step, date, report, sealed, "sealDate", "therapistName", staff_id, dx,
                          assessment, dialogue, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15, $16, $17)`,
    [
      id,
      patientId,
      status,
      step,
      date,
      report,
      sealed ? 1 : 0,
      sealed ? sealDate : "",
      therapistName,
      staffId,
      dx,
      assessment,
      dialogue,
      token,
      CREATED_AT,
      status === "final" ? CREATED_AT : null,
      clinic,
    ],
  );
  return { id, token };
}

/** A PNG a browser decodes. */
function realPng(width: number, height: number): Bytes {
  const rows = Buffer.alloc((1 + width * 3) * height, 0x66);
  for (let y = 0; y < height; y++) rows[y * (1 + width * 3)] = 0; // filter: none
  return concat(PNG_SIGNATURE, ihdr(width, height), pngChunk("IDAT", concat(deflateSync(rows))), pngChunk("IEND"));
}

/**
 * The clinic's name, phone, address and logo. `profile` "phone" leaves the
 * address out, which the table forbids today and ClinicProfile's type allows:
 * the column's NOT NULL is dropped in this test database for it.
 */
async function setClinic(
  id: string,
  { profile = "full" as "full" | "phone" | "none", logo = true, name = CLINIC_NAME } = {},
): Promise<void> {
  await db.query(`UPDATE clinics SET name = $2 WHERE id = $1`, [id, name]);
  await db.query(`DELETE FROM clinic_profiles WHERE clinic_id = $1`, [id]);
  if (profile === "phone") await db.query(`ALTER TABLE clinic_profiles ALTER COLUMN address DROP NOT NULL`);
  if (profile !== "none") {
    await db.query(`INSERT INTO clinic_profiles(clinic_id, phone, address) VALUES ($1, $2, $3)`, [
      id,
      PHONE,
      profile === "phone" ? null : ADDRESS,
    ]);
  }
  await db.query(`DELETE FROM clinic_logos WHERE clinic_id = $1`, [id]);
  if (logo) {
    await db.query(`INSERT INTO clinic_logos(clinic_id, content_type, image) VALUES ($1, 'image/png', $2)`, [
      id,
      Buffer.from(realPng(240, 80)),
    ]);
  }
}

/** The audit rows, as admin, for one session or all. */
const auditRows = (sessionId?: string) =>
  db.query(
    `SELECT clinic_id, staff_id, patient_id, kind, session_id FROM audit_events WHERE $1::text IS NULL OR session_id = $1 ORDER BY id`,
    [sessionId ?? null],
  );

/** The founder's hand edit of a subscription, as admin, in one transaction. */
async function founder(clinic: string, set: string): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET reason = 'test', ${set} WHERE clinic_id = $1`, [clinic]);
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

/** One counted report slot, taken as the app takes one. */
async function countedSlot(clinic: string): Promise<void> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query(`SELECT set_config('app.clinic_id', $1, false)`, [clinic]);
    const r = (await client.query(`SELECT public.report_reserve($1::text, 'session_report') AS r`, [clinic])).rows[0].r;
    if (r.answer !== "reserved") throw new Error(`setup: report_reserve answered ${JSON.stringify(r)}`);
    await client.query(`SELECT public.report_settle($1::text, $2::bigint, 'counted')`, [clinic, r.id]);
  } finally {
    await client.end();
  }
}

/** The clinic's allowance as the app reads it. */
async function usageOf(clinic: string): Promise<unknown> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query(`SELECT set_config('app.clinic_id', $1, false)`, [clinic]);
    return (await client.query(`SELECT public.report_allowance_state($1::text) AS r`, [clinic])).rows[0].r;
  } finally {
    await client.end();
  }
}

/* ─── HTTP ─────────────────────────────────────────────────────────────── */

const reportPath = (id: string) => `/report/${id}`;

async function get(urlPath: string, { as = "", rsc = false } = {}) {
  const headers: Record<string, string> = {};
  if (as) headers.cookie = as;
  if (rsc) headers.RSC = "1";
  const res = await fetch(server.base + urlPath, { headers, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  return {
    status: res.status,
    location: res.headers.get("location"),
    type: (res.headers.get("content-type") ?? "").split(";")[0],
    text: await res.text(),
  };
}

/** The page's HTML and its RSC payload; both must answer 200 as what they claim to be. */
async function both(urlPath: string, as: string): Promise<{ html: string; rsc: string }> {
  const html = await get(urlPath, { as });
  const rsc = await get(urlPath, { as, rsc: true });
  expect(
    { html: [html.status, html.type], rsc: [rsc.status, rsc.type] },
    `GET ${urlPath}`,
  ).toEqual({ html: [200, "text/html"], rsc: [200, "text/x-component"] });
  return { html: html.text, rsc: rsc.text };
}

/** Which of `words` the HTML or the RSC payload contains. */
const leaked = (pages: { html: string; rsc: string }, words: string[]) =>
  words.filter((w) => pages.html.includes(w) || pages.rsc.includes(w));

/* ─── The browser ──────────────────────────────────────────────────────── */

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #270 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** Runs `fn` on a new page signed in as `as`, and closes its context. */
async function withPage(
  as: Account,
  fn: (page: Page, context: BrowserContext) => Promise<void>,
  { width = 1280 } = {},
): Promise<void> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  try {
    await context.addCookies([{ name: "mada_session", value: as.token, url: server.base }]);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await fn(page, context);
  } finally {
    await context.close();
  }
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** The visible text of every element matching `selector`, whitespace collapsed. */
const textsOf = async (page: Page, selector: string) => (await page.locator(selector).allInnerTexts()).map(squash);

/** Opens the report page, which must answer 200. */
async function openReport(page: Page, id: string): Promise<void> {
  const response = await page.goto(server.base + reportPath(id), { waitUntil: "domcontentloaded" });
  expect(response?.status(), `the report page of ${id}`).toBe(200);
  await page.locator(".rp-wrap").waitFor();
}

/** Waits until React has taken over the print button, so a click reaches it. */
async function hydratedPrintButton(page: Page) {
  const button = page.getByRole("button", { name: PRINT_PAGE });
  await button.waitFor();
  await page.waitForFunction(
    () => Object.keys(document.querySelector(".rp-bar button") ?? {}).some((k) => k.startsWith("__reactProps")),
    undefined,
    { polling: 50 },
  );
  return button;
}

/** Waits for every logo of the report to have finished loading. */
const logoLoaded = (page: Page) =>
  page.waitForFunction(() => document.querySelector<HTMLImageElement>(".rp img.clinic-logo")?.complete === true, undefined, {
    polling: 50,
  });

/** Replaces window.print, before any script of the page, with one that records whether the logo had loaded. */
const stubPrint = (page: Page) =>
  page.addInitScript(() => {
    const w = window as unknown as { __prints: (boolean | null)[] };
    w.__prints = [];
    window.print = () => {
      const img = document.querySelector<HTMLImageElement>(".rp img.clinic-logo");
      w.__prints.push(img ? img.complete : null);
    };
  });

const prints = (page: Page) => page.evaluate(() => (window as unknown as { __prints: (boolean | null)[] }).__prints);

/** Waits up to 5 s for print to have run; never throws, the assertion reads the calls after. */
async function waitForPrint(page: Page): Promise<void> {
  await page
    .waitForFunction(() => (window as unknown as { __prints: unknown[] }).__prints.length > 0, undefined, {
      timeout: 5000,
      polling: 50,
    })
    .catch(() => {});
}

/* ─── The session screen ───────────────────────────────────────────────── */

const card = ".view .card:has(.pkg)";
const draft = ".view .report-draft";

/** The report step of a session. */
async function openStep(page: Page, id: string): Promise<void> {
  const response = await page.goto(`${server.base}/session?id=${id}`, { waitUntil: "domcontentloaded" });
  expect(response?.status(), "the session page").toBe(200);
  await page.locator(card).waitFor();
}

/**
 * Stops the page's timers (`page.clock.install()` must have run before the
 * page loaded): the 800 ms autosave can't fire unless the test runs the clock,
 * so a click after this is always inside the debounce.
 */
const stopClock = (page: Page) => page.clock.pauseAt(new Date(Date.now() + 60_000));

/** The PATCH requests the page sends and the report pages it navigates to, in order. */
function watch(page: Page) {
  const log: string[] = [];
  const isPatch = (r: Request) => r.method() === "PATCH" && new URL(r.url()).pathname.startsWith("/api/sessions/");
  page.on("request", (r) => {
    const { pathname } = new URL(r.url());
    if (isPatch(r)) log.push("PATCH sent");
    else if (r.isNavigationRequest() && pathname.startsWith("/report/")) log.push("report requested");
  });
  page.on("response", (r) => {
    if (isPatch(r.request())) log.push("PATCH answered");
  });
  return log;
}

async function paste(page: Page, text: string): Promise<void> {
  await page.locator(`${card} > .mode-toggle button`, { hasText: MANUAL_MODE }).click();
  await page.locator(`${card} textarea.tall`).fill(text);
  await page.locator(`${card} button`, { hasText: REVIEW_PASTED }).click();
}

const seal = (page: Page) => page.locator(`${draft} .rf button`, { hasText: SEAL }).click();
const printButton = (page: Page) => page.locator(`${draft} .rf button`, { hasText: PRINT_REPORT });

/** Unseals, replaces the report in the editor and seals again. */
async function reseal(page: Page, text: string): Promise<void> {
  await page.locator(`${draft} .rf button`, { hasText: UNSEAL }).click();
  await page.locator(`${draft} .rh button`, { hasText: EDIT }).click();
  await page.locator(`${draft} textarea`).fill(text);
  await seal(page);
}

/** Waits for the report page and returns its body's text. */
async function printedBody(page: Page, id: string): Promise<string> {
  await page.waitForURL((u) => u.pathname === reportPath(id));
  await page.locator(".rp-wrap").waitFor();
  return (await textsOf(page, ".rp-body")).join("\n");
}

const storedReport = async (id: string) =>
  (await db.query(`SELECT report, sealed FROM sessions WHERE id = $1`, [id]))[0];

/** Under print media, how many of the report step's card, textareas and package are visible; on screen they are. */
async function visibleInPrint(page: Page, label: string): Promise<void> {
  const parts = { card, textarea: `${card} textarea`, ".pkg": ".view .pkg" };
  const count = async () => {
    const out: Record<string, number> = {};
    for (const [name, selector] of Object.entries(parts)) {
      let visible = 0;
      for (const el of await page.locator(selector).all()) if (await el.isVisible()) visible++;
      out[name] = visible;
    }
    return out;
  };
  const onScreen = await count();
  expect({ card: onScreen.card, ".pkg": onScreen[".pkg"] }, `${label}, on screen`).toEqual({ card: 1, ".pkg": 1 });
  await page.emulateMedia({ media: "print" });
  expect(await count(), `${label}, in print`).toEqual({ card: 0, textarea: 0, ".pkg": 0 });
  await page.emulateMedia({ media: "screen" });
}

/* ─── PDF ──────────────────────────────────────────────────────────────── */

const pageCount = (pdf: Buffer) => (pdf.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length;

const LONG_TOKEN = "SNTLtoken".padEnd(200, "x");

const LONG_REPORT = [
  ...Array.from({ length: 30 }, (_, i) =>
    [
      `## القسم رقم ${i + 1}`,
      "يصف المريض ألماً يزداد مع الجلوس الطويل ويخف مع الحركة الخفيفة خلال اليوم.",
      "",
      "- متابعة وضعية الجلوس أثناء العمل",
      "- تسجيل شدة الألم صباحاً ومساءً",
      "- مراجعة التمارين في الزيارة القادمة",
      "",
    ].join("\n"),
  ),
  "## ملخص",
  "يستمر المريض في متابعة البرنامج ويلاحظ تحسناً تدريجياً في الحركة اليومية. ".repeat(40).trim(),
  "",
  LONG_TOKEN,
].join("\n");

/* ─── Setup ────────────────────────────────────────────────────────────── */

beforeAll(async () => {
  db = await createTestDb();
  dataDir = makeDataDir();
  server = await startServer({
    dataDir,
    env: {
      DATABASE_URL: db.url,
      RAILWAY_ENVIRONMENT_NAME: "",
      SENTRY_DEBUG_ROUTE: "",
      MADA_PAYMENTS: "",
      MADA_CLINIC_ID: undefined,
    },
  });
  await migrate(server.base);
  for (const id of [C2, RO, LIMITED]) {
    await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, `عيادة ${id}`, CREATED_AT]);
  }
  accounts.owner = await signIn(server.base, db, { clinicId: C1, role: "owner" });
  accounts.therapist = await signIn(server.base, db, { clinicId: C1, role: "therapist" });
  accounts.otherOwner = await signIn(server.base, db, { clinicId: C2, role: "owner" });
  accounts.otherTherapist = await signIn(server.base, db, { clinicId: C2, role: "therapist" });
  accounts.readOnly = await signIn(server.base, db, { clinicId: RO, role: "owner" });
  accounts.limited = await signIn(server.base, db, { clinicId: LIMITED, role: "owner" });
  browser = await launchBrowser();
}, 2 * SERVER_START_MS + 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  await db?.drop();
});

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#270 the printable session report (270-0)", () => {
  it(
    "T1: a sealed session, draft and final, prints the clinic, the patient, the stamped therapist, the session date, the seal line and the whole report",
    async () => {
      // Mistake caught: an item missing; the therapist taken from the current staff name or from the viewer.
      await setClinic(C1);
      const creator = await signIn(server.base, db, { clinicId: C1, role: "therapist" });
      const patient = await makePatient();
      const lines = ["## ملخص الجلسة", "SNTL-line-first يشكو المريض من ألم", "- بند أول", "- بند ثان", "SNTL-line-last نهاية التقرير"];
      const shown = ["ملخص الجلسة", "SNTL-line-first يشكو المريض من ألم", "بند أول", "بند ثان", "SNTL-line-last نهاية التقرير"];
      const sessions = [];
      for (const status of ["draft", "final"] as const) {
        sessions.push({
          status,
          ...(await makeSession({ patientId: patient.id, status, report: lines.join("\n"), staffId: creator.staffId })),
        });
      }
      // The names now held differ from the one stamped on the sessions.
      await db.query(`UPDATE staff SET name = 'SNTL-renamed-creator' WHERE id = $1`, [creator.staffId]);
      await db.query(`UPDATE staff SET name = 'SNTL-viewer' WHERE id = $1`, [accounts.owner.staffId]);
      // The server formats it with the same ICU: `fmtDate`'s options.
      const date = new Date(`${SESSION_DATE}T00:00:00`).toLocaleDateString("ar-SA-u-ca-gregory", {
        year: "numeric",
        month: "long",
        day: "numeric",
      });

      for (const s of sessions) {
        await withPage(accounts.owner, async (page) => {
          await openReport(page, s.id);
          await logoLoaded(page);
          const [head] = await textsOf(page, ".rp-head");
          const [info] = await textsOf(page, ".rp-info");
          const [body] = await textsOf(page, ".rp-body");
          const all = (await textsOf(page, ".rp-wrap")).join(" ");
          const logo = await page.locator(".rp-head img.clinic-logo").evaluate((img: HTMLImageElement) => ({
            src: img.getAttribute("src"),
            width: img.naturalWidth,
          }));
          expect(
            {
              "clinic name": head?.includes(CLINIC_NAME),
              phone: await textsOf(page, '.rp-head bdi[dir="ltr"]'),
              address: head?.includes(ADDRESS),
              logo,
              title: await textsOf(page, "article.rp h1"),
              patient: info?.includes(`المريض: ${patient.name}`),
              therapist: info?.includes(`المعالج: ${THERAPIST}`),
              date: info?.includes(squash(`تاريخ الجلسة: ${date}`)),
              seal: await textsOf(page, ".rp-seal"),
              "report lines missing": shown.filter((l) => !body?.includes(l)),
              "current names shown": ["SNTL-renamed-creator", "SNTL-viewer"].filter((n) => all.includes(n)),
            },
            `${s.status} session`,
          ).toEqual({
            "clinic name": true,
            phone: [PHONE],
            address: true,
            logo: { src: `/api/handout/${s.token}/logo`, width: 240 },
            title: [TITLE],
            patient: true,
            therapist: true,
            date: true,
            seal: [squash(`معتمد — ${THERAPIST} · ${SEAL_DATE}`)],
            "report lines missing": [],
            "current names shown": [],
          });
        });
      }
    },
    TIMEOUT,
  );

  it(
    "T2: an unsealed session, and a sealed one with a blank report, send a refusal and neither the report nor the patient",
    async () => {
      // Mistake caught: unapproved text sent, even hidden.
      await setClinic(C1);
      const patient = await makePatient();
      const unsealed = await makeSession({ patientId: patient.id, report: "SNTL-unapproved-report", sealed: false });
      const blank = await makeSession({ patientId: patient.id, report: "  \n\t \n " });
      const control = await makeSession({ patientId: patient.id, report: "SNTL-unapproved-report" });

      const sealed = await both(reportPath(control.id), accounts.owner.cookie);
      expect(
        {
          "report in HTML": sealed.html.includes("SNTL-unapproved-report"),
          "report in RSC": sealed.rsc.includes("SNTL-unapproved-report"),
          "patient in HTML": sealed.html.includes(patient.name),
          "patient in RSC": sealed.rsc.includes(patient.name),
        },
        "the control: the same words, sealed",
      ).toEqual({ "report in HTML": true, "report in RSC": true, "patient in HTML": true, "patient in RSC": true });

      for (const [label, s] of [
        ["unsealed", unsealed],
        ["sealed, blank report", blank],
      ] as const) {
        const pages = await both(reportPath(s.id), accounts.owner.cookie);
        expect(leaked(pages, ["SNTL-unapproved-report", patient.name]), `${label}: sent`).toEqual([]);
        await withPage(accounts.owner, async (page) => {
          await openReport(page, s.id);
          expect(
            {
              refusal: (await textsOf(page, "main.rp-wrap")).join(" ").includes(NOT_APPROVED),
              ".rp": await page.locator(".rp").count(),
              "print buttons": await page.getByRole("button", { name: PRINT_PAGE }).count(),
            },
            label,
          ).toEqual({ refusal: true, ".rp": 0, "print buttons": 0 });
        });
        expect(await auditRows(s.id), `${label}: audit rows`).toEqual([]);
      }
    },
    TIMEOUT,
  );

  it(
    "T3: the page follows the stored seal and text, and never shows another session's report",
    async () => {
      // Mistake caught: cached or stale text.
      const patient = await makePatient();
      const s = await makeSession({ patientId: patient.id, report: "SNTL-report-A" });
      await makeSession({ patientId: patient.id, report: "SNTL-report-other" });
      const words = ["SNTL-report-A", "SNTL-report-B", "SNTL-report-other"];
      const see = async () => {
        const pages = await both(reportPath(s.id), accounts.owner.cookie);
        return { html: words.filter((w) => pages.html.includes(w)), rsc: words.filter((w) => pages.rsc.includes(w)) };
      };
      const patch = async (body: Record<string, unknown>) => {
        const a = await request(server.base, "PATCH", `/api/sessions/${s.id}`, { body, cookie: accounts.owner.cookie });
        expect(a.status, "the PATCH").toBe(200);
      };

      expect(await see(), "sealed with A").toEqual({ html: ["SNTL-report-A"], rsc: ["SNTL-report-A"] });
      await patch({ report: "SNTL-report-B", sealed: false, sealDate: "" });
      expect(await see(), "unsealed with B").toEqual({ html: [], rsc: [] });
      expect((await get(reportPath(s.id), { as: accounts.owner.cookie })).text).toContain(NOT_APPROVED);
      await patch({ report: "SNTL-report-B", sealed: true, sealDate: SEAL_DATE });
      expect(await see(), "sealed with B").toEqual({ html: ["SNTL-report-B"], rsc: ["SNTL-report-B"] });
    },
    TIMEOUT,
  );

  it(
    "T4: the printed body reads as the sealed preview does, shows markup as text and carries no other field of the session",
    async () => {
      // Mistake caught: a second renderer, injected HTML, extra fields.
      const report = [
        "# التقييم السريري",
        "",
        "**الخطة:**",
        "3. بند   أول",
        "7. بند **مهم** ثان",
        "",
        "  - نقطة *مائلة* هنا  ",
        "",
        "<script>window.__injected = 1</script>",
        '<img src="x" onerror="window.__injected = 2">',
      ].join("\n");
      const hidden = ["SNTL-dx-hidden", "SNTL-assessment-hidden", "SNTL-dialogue-hidden"];
      const patient = await makePatient();
      const s = await makeSession({
        patientId: patient.id,
        report,
        dx: hidden[0],
        assessment: hidden[1],
        dialogue: hidden[2],
      });

      let preview = "";
      await withPage(accounts.owner, async (page) => {
        await openStep(page, s.id);
        preview = (await page.locator(`${draft} .report-preview`).innerText()).trim();
      });
      expect(preview, "the sealed preview").toContain("<script>window.__injected = 1</script>");

      expect(leaked(await both(reportPath(s.id), accounts.owner.cookie), hidden), "other fields sent").toEqual([]);

      await withPage(accounts.owner, async (page) => {
        const dialogs: string[] = [];
        page.on("dialog", (d) => {
          dialogs.push(d.message());
          void d.dismiss();
        });
        await openReport(page, s.id);
        await page.waitForLoadState("load");
        expect((await page.locator(".rp-body").innerText()).trim()).toBe(preview);
        expect({
          elements: await page.locator(".rp-body script, .rp-body img").count(),
          ran: await page.evaluate(() => (window as unknown as { __injected?: number }).__injected ?? null),
          dialogs,
        }).toEqual({ elements: 0, ran: null, dialogs: [] });
      });
    },
    TIMEOUT,
  );

  it(
    "T5: what the clinic or the session lacks leaves no label, separator or image",
    async () => {
      // Mistake caught: blank fields, a broken logo on older clinics.
      const patient = await makePatient();
      const cases = [
        { label: "no profile row", clinic: { profile: "none" as const, logo: false }, fields: {} },
        { label: "phone only", clinic: { profile: "phone" as const, logo: false }, fields: {} },
        { label: "no logo", clinic: { logo: false }, fields: {} },
        { label: "empty therapist", clinic: {}, fields: { therapistName: "" } },
        { label: "empty seal date", clinic: {}, fields: { sealDate: "" } },
        { label: "empty therapist and seal date", clinic: {}, fields: { therapistName: "", sealDate: "" } },
      ];
      for (const { label, clinic, fields } of cases) {
        await setClinic(C1, clinic);
        const s = await makeSession({ patientId: patient.id, report: "تقرير قصير", ...fields });
        const { profile = "full", logo = true } = clinic as { profile?: string; logo?: boolean };
        const { therapistName = THERAPIST, sealDate = SEAL_DATE } = fields as { therapistName?: string; sealDate?: string };
        await withPage(accounts.owner, async (page) => {
          await openReport(page, s.id);
          const [head = ""] = await textsOf(page, ".rp-head");
          const [info = ""] = await textsOf(page, ".rp-info");
          const [seals = ""] = await textsOf(page, ".rp-seal");
          const emptyInHead = await page.locator(".rp-head *").evaluateAll(
            (els) =>
              els.filter((el) => !el.matches("img") && !el.querySelector("img") && !el.matches("br") && !el.textContent?.trim())
                .length,
          );
          expect(
            {
              name: head.includes(CLINIC_NAME),
              phone: head.includes(PHONE),
              address: head.includes(ADDRESS),
              "bdi elements": await page.locator(".rp-head bdi").count(),
              "empty elements in the head": emptyInHead,
              "separators in the head": /[—·:]/.test(head),
              images: await page.locator(".rp-wrap img").count(),
              "therapist label": info.includes("المعالج"),
              "separators in the info": /[—·]/.test(info),
              seal: seals,
            },
            label,
          ).toEqual({
            name: true,
            phone: profile !== "none",
            address: profile === "full",
            "bdi elements": profile === "none" ? 0 : 1,
            "empty elements in the head": 0,
            "separators in the head": false,
            images: logo ? 1 : 0,
            "therapist label": therapistName !== "",
            "separators in the info": false,
            seal: squash(`معتمد${therapistName ? ` — ${therapistName}` : ""}${sealDate ? ` · ${sealDate}` : ""}`),
          });
          if (profile === "none" && !logo) expect(head, `${label}: the head`).toBe(CLINIC_NAME);
        });
      }
    },
    TIMEOUT,
  );

  it(
    "T6: another clinic's owner and therapist see for a c1 session exactly what they see for an unknown id, with no data and no audit row",
    async () => {
      // Mistake caught: a tenancy leak or an id oracle.
      await setClinic(C1);
      const patient = await makePatient();
      const s = await makeSession({ patientId: patient.id, report: "SNTL-tenant-report" });
      const before = await auditRows();
      for (const who of [accounts.otherOwner, accounts.otherTherapist]) {
        const seen: Record<string, string[]> = {};
        for (const id of [s.id, "sNOPE"]) {
          await withPage(who, async (page) => {
            await openReport(page, id);
            seen[id] = await textsOf(page, ".rp-wrap");
          });
        }
        expect(seen[s.id]).toEqual(seen.sNOPE);
        expect(seen.sNOPE.join(" ")).toContain(NOT_FOUND);
        const pages = await both(reportPath(s.id), who.cookie);
        expect(leaked(pages, ["SNTL-tenant-report", patient.name, CLINIC_NAME, ADDRESS, PHONE, THERAPIST, s.token])).toEqual([]);
      }
      expect(await auditRows(), "audit rows after the refused views").toEqual(before);
      // The control: the session is there for its own clinic.
      expect((await get(reportPath(s.id), { as: accounts.owner.cookie })).text).toContain("SNTL-tenant-report");
    },
    TIMEOUT,
  );

  it(
    "T7: with no cookie or a revoked one the page answers 307 to /signin with no data",
    async () => {
      // Mistake caught: an open page.
      const patient = await makePatient();
      const s = await makeSession({ patientId: patient.id, report: "SNTL-signed-out-report" });
      const revoked = await signIn(server.base, db, { clinicId: C1, role: "therapist" });
      await db.query(`UPDATE auth_sessions SET revoked_at = now() WHERE staff_id = $1`, [revoked.staffId]);
      for (const [label, as] of [
        ["no cookie", ""],
        ["a revoked cookie", revoked.cookie],
      ]) {
        const a = await get(reportPath(s.id), { as });
        expect(
          {
            status: a.status,
            to: a.location === null ? null : new URL(a.location, server.base).pathname,
            data: ["SNTL-signed-out-report", patient.name].filter((w) => a.text.includes(w)),
          },
          label,
        ).toEqual({ status: 307, to: "/signin", data: [] });
      }
    },
    TIMEOUT,
  );

  it(
    "T8: a c1 therapist and a read_only clinic both get the report",
    async () => {
      // Mistake caught: a role or read-only gate added.
      const mine = await makePatient();
      const s = await makeSession({ patientId: mine.id, report: "SNTL-therapist-report" });
      const theirs = await makePatient(RO);
      const ro = await makeSession({ clinic: RO, patientId: theirs.id, report: "SNTL-readonly-report" });
      await founder(RO, `status = 'read_only'`);
      expect((await db.query(`SELECT status FROM subscriptions WHERE clinic_id = $1`, [RO]))[0].status).toBe("read_only");
      for (const [who, id, words] of [
        [accounts.therapist, s.id, "SNTL-therapist-report"],
        [accounts.readOnly, ro.id, "SNTL-readonly-report"],
      ] as const) {
        await withPage(who, async (page) => {
          await openReport(page, id);
          expect(await textsOf(page, ".rp-body"), id).toEqual([words]);
          expect(await page.getByRole("button", { name: PRINT_PAGE }).count(), id).toBe(1);
        });
      }
    },
    TIMEOUT,
  );

  it(
    "T9: one approved view writes one session_opened row for the viewer, and with the audit insert broken the page refuses and sends nothing",
    async () => {
      // Mistake caught: an unaudited read, or failing open.
      const patient = await makePatient();
      const s = await makeSession({ patientId: patient.id, report: "SNTL-audited-report" });
      const viewer = accounts.therapist;
      expect(await auditRows(s.id)).toEqual([]);
      const view = await get(reportPath(s.id), { as: viewer.cookie });
      expect({ status: view.status, report: view.text.includes("SNTL-audited-report") }).toEqual({ status: 200, report: true });
      const rows = [{ clinic_id: C1, staff_id: viewer.staffId, patient_id: patient.id, kind: "session_opened", session_id: s.id }];
      expect(await auditRows(s.id)).toEqual(rows);

      await db.query(`REVOKE INSERT ON audit_events FROM mada_app`);
      try {
        const pages = await both(reportPath(s.id), viewer.cookie);
        expect(leaked(pages, ["SNTL-audited-report", patient.name]), "sent while unrecorded").toEqual([]);
        await withPage(viewer, async (page) => {
          await openReport(page, s.id);
          expect({
            refusal: (await textsOf(page, "main.rp-wrap")).join(" ").includes(OPEN_REFUSED),
            ".rp": await page.locator(".rp").count(),
            "print buttons": await page.getByRole("button", { name: PRINT_PAGE }).count(),
          }).toEqual({ refusal: true, ".rp": 0, "print buttons": 0 });
        });
        expect(await auditRows(s.id)).toEqual(rows);
      } finally {
        await db.query(`GRANT INSERT ON audit_events TO mada_app`);
      }
    },
    TIMEOUT,
  );

  it(
    "T10: viewing and printing leave the report ledger and the clinic's usage unchanged and request no /api/report",
    async () => {
      // Mistake caught: printing that costs allowance.
      await db.query(
        `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                           report_allowance_per_seat, features, active, public, created_at)
         VALUES ('individual', 1, 'خطة', 'Plan', 20000, 1, 1, 3, '{}', true, true, $1)`,
        [CREATED_AT],
      );
      await founder(
        LIMITED,
        `status = 'active', plan_code = 'individual', plan_version = 1, seats = 1, price_per_seat_override_halalas = NULL,
         current_period_start = now() - interval '1 day', current_period_end = now() + interval '20 days'`,
      );
      await countedSlot(LIMITED);
      const patient = await makePatient(LIMITED);
      const s = await makeSession({ clinic: LIMITED, patientId: patient.id, report: "SNTL-allowance-report" });
      const ledger = async () => ({
        rows: (await db.query(`SELECT count(*)::int AS n FROM report_generations`))[0].n,
        usage: await usageOf(LIMITED),
      });
      const before = await ledger();
      expect(before).toEqual({ rows: 1, usage: { limited: true, used: 1, allowed: 3 } });

      await withPage(accounts.limited, async (page) => {
        const asked: string[] = [];
        page.on("request", (r) => {
          const { pathname } = new URL(r.url());
          if (pathname.startsWith("/api/report")) asked.push(`${r.method()} ${pathname}`);
        });
        await stubPrint(page);
        await openReport(page, s.id);
        expect(await textsOf(page, ".rp-body")).toEqual(["SNTL-allowance-report"]);
        await (await hydratedPrintButton(page)).click();
        await waitForPrint(page);
        expect({ prints: (await prints(page)).length, asked }).toEqual({ prints: 1, asked: [] });
      });
      expect(await ledger()).toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "T11: the report step's print button saves what is on screen first and only that, stays when the save fails, and the step itself prints nothing",
    async () => {
      // Mistake caught: a stale print; navigating after a failed save; Ctrl+P printing a draft.
      await setClinic(C1);
      const patient = await makePatient();
      const fresh = () => makeSession({ patientId: patient.id, sealed: false });
      const sealedWith = (report: string) => makeSession({ patientId: patient.id, report });

      // Paste, seal and print, then unseal, edit, re-seal and print, each inside the debounce.
      const a = await fresh();
      await withPage(accounts.owner, async (page) => {
        await page.clock.install();
        const log = watch(page);
        await openStep(page, a.id);
        await stopClock(page);
        await paste(page, "SNTL-pasted-text");
        expect(await printButton(page).count(), "print buttons while unsealed").toBe(0);
        await seal(page);
        await printButton(page).waitFor();
        expect(log, "nothing saved before the click").toEqual([]);
        await printButton(page).click();
        expect(await printedBody(page, a.id)).toBe("SNTL-pasted-text");
        expect(log, "the save is answered before the report is asked for").toEqual([
          "PATCH sent",
          "PATCH answered",
          "report requested",
        ]);

        await openStep(page, a.id);
        log.length = 0;
        await reseal(page, "SNTL-edited-text");
        expect(log, "nothing saved before the second click").toEqual([]);
        await printButton(page).click();
        expect(await printedBody(page, a.id)).toBe("SNTL-edited-text");
        expect(log).toEqual(["PATCH sent", "PATCH answered", "report requested"]);
      });

      // The save fails: the screen stays.
      const failing = await sealedWith("SNTL-before-failure");
      await withPage(accounts.owner, async (page) => {
        await page.clock.install();
        const log = watch(page);
        await page.route(
          (url) => url.pathname === `/api/sessions/${failing.id}`,
          (route) =>
            route.request().method() === "PATCH"
              ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"internal"}' })
              : route.continue(),
        );
        await openStep(page, failing.id);
        await stopClock(page);
        await reseal(page, "SNTL-never-saved");
        await printButton(page).click();
        await page.locator(".toast.show", { hasText: SAVE_FAILED }).waitFor();
        // Long enough for a navigation that should not happen to be requested.
        await page.waitForTimeout(500);
        expect({ path: new URL(page.url()).pathname, log }).toEqual({ path: "/session", log: ["PATCH sent", "PATCH answered"] });
        expect(await storedReport(failing.id)).toEqual({ report: "SNTL-before-failure", sealed: 1 });
      });

      // (a) An autosave is in flight: no second save, no navigation, until it is answered.
      const held = await sealedWith("SNTL-before-hold");
      await withPage(accounts.owner, async (page) => {
        await page.clock.install();
        const log = watch(page);
        const routes: Route[] = [];
        let holding = true;
        await page.route(
          (url) => url.pathname === `/api/sessions/${held.id}`,
          (route) => {
            if (route.request().method() === "PATCH" && holding) routes.push(route);
            else return route.continue();
          },
        );
        await openStep(page, held.id);
        await stopClock(page);
        await reseal(page, "SNTL-held-text");
        const sent = page.waitForRequest((r) => r.method() === "PATCH");
        await page.clock.runFor(1000);
        await sent;
        await printButton(page).click();
        // The button's disabled state says the print is waiting; then time for a second save to show itself.
        await page
          .locator(`${draft} .rf button:disabled`, { hasText: PRINT_REPORT })
          .waitFor({ timeout: 3000 })
          .catch(() => {});
        await page.clock.runFor(2000);
        await page.waitForTimeout(500);
        expect({ path: new URL(page.url()).pathname, log: [...log] }, "while the save is held").toEqual({
          path: "/session",
          log: ["PATCH sent"],
        });
        holding = false;
        for (const route of routes) await route.continue();
        expect(await printedBody(page, held.id)).toBe("SNTL-held-text");
      });

      // (b) Nothing unsaved here, and the stored report has moved on: this tab saves nothing.
      const moved = await sealedWith("SNTL-on-screen");
      await withPage(accounts.owner, async (page) => {
        await page.clock.install();
        const log = watch(page);
        await openStep(page, moved.id);
        await stopClock(page);
        await printButton(page).waitFor();
        const patched = await request(server.base, "PATCH", `/api/sessions/${moved.id}`, {
          body: { report: "SNTL-from-the-api", sealed: true, sealDate: SEAL_DATE },
          cookie: accounts.owner.cookie,
        });
        expect(patched.status).toBe(200);
        await printButton(page).click();
        expect(await printedBody(page, moved.id)).toBe("SNTL-from-the-api");
        expect(log, "the tab's own requests").toEqual(["report requested"]);
        expect(await storedReport(moved.id)).toEqual({ report: "SNTL-from-the-api", sealed: 1 });
      });

      // Ctrl+P on the step: the card, its textareas and the package don't print.
      const printed = await fresh();
      await withPage(accounts.owner, async (page) => {
        await openStep(page, printed.id);
        await paste(page, "SNTL-on-the-step");
        await page.locator(`${draft} .rh button`, { hasText: EDIT }).click();
        await page.locator(`${draft} textarea`).waitFor();
        await visibleInPrint(page, "unsealed");
        await seal(page);
        await printButton(page).waitFor();
        await visibleInPrint(page, "sealed");
      });
    },
    TIMEOUT,
  );

  it(
    "T12: a long report prints on three A4 pages or more without overflow or clipping, and a two-line one on exactly one",
    async () => {
      // Mistake caught: clipped or single-page output, a spurious blank page.
      await setClinic(C1);
      const patient = await makePatient();
      const long = await makeSession({ patientId: patient.id, report: LONG_REPORT });
      const short = await makeSession({ patientId: patient.id, report: "السطر الأول\nالسطر الثاني" });
      const overflow = (page: Page) =>
        page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

      await withPage(
        accounts.owner,
        async (page) => {
          await openReport(page, long.id);
          await logoLoaded(page);
          await page.evaluate(() => document.fonts.ready);
          expect(await page.locator(".rp-bar").isVisible(), "the bar on screen").toBe(true);
          expect(await overflow(page), "horizontal overflow on screen").toBeLessThanOrEqual(0);

          await page.emulateMedia({ media: "print" });
          const inPrint = await page.evaluate(() => {
            const body = document.querySelector(".rp-body")!;
            const h4 = body.querySelector("h4")!;
            const hidden: string[] = [];
            for (let el = body.parentElement; el; el = el.parentElement) {
              const s = getComputedStyle(el);
              if ([s.overflow, s.overflowX, s.overflowY].includes("hidden")) hidden.push(`${el.tagName} ${el.className}`);
            }
            return { "break-after of an h4": getComputedStyle(h4).breakAfter, "ancestors with overflow hidden": hidden };
          });
          expect({ ...inPrint, "the bar shows": await page.locator(".rp-bar").isVisible() }).toEqual({
            "break-after of an h4": "avoid",
            "ancestors with overflow hidden": [],
            "the bar shows": false,
          });
          expect(await overflow(page), "horizontal overflow in print").toBeLessThanOrEqual(0);

          const pdf = await page.pdf({ format: "A4" });
          if (process.env.MADA_PDF_OUT) writeFileSync(process.env.MADA_PDF_OUT, pdf);
          expect(pageCount(pdf), "pages of the long report").toBeGreaterThanOrEqual(3);
        },
        { width: 700 },
      );

      await withPage(
        accounts.owner,
        async (page) => {
          await openReport(page, short.id);
          await logoLoaded(page);
          await page.evaluate(() => document.fonts.ready);
          expect(pageCount(await page.pdf({ format: "A4" })), "pages of the two-line report").toBe(1);
        },
        { width: 700 },
      );
    },
    TIMEOUT,
  );

  it(
    "T14: the patient file links each sealed session to its report, and the report's button prints once, after the logo",
    async () => {
      // Mistake caught: no way to print a finished session; printing without the logo.
      await setClinic(C1);
      const patient = await makePatient();
      const rows: { dx: string; status: "draft" | "final"; sealed: boolean; id: string }[] = [];
      for (const status of ["draft", "final"] as const) {
        for (const sealed of [true, false]) {
          const dx = `SNTL-row-${status}-${sealed ? "sealed" : "unsealed"}`;
          const s = await makeSession({ patientId: patient.id, status, sealed, dx, report: "تقرير" });
          rows.push({ dx, status, sealed, id: s.id });
        }
      }

      await withPage(accounts.owner, async (page) => {
        // Every client-side navigation the file makes, kept across the full load that follows.
        await page.addInitScript(() => {
          const push = history.pushState.bind(history);
          history.pushState = (data, unused, url) => {
            sessionStorage.setItem("pushed", `${sessionStorage.getItem("pushed") ?? ""} ${String(url)}`);
            push(data, unused, url);
          };
        });
        await page.goto(`${server.base}/patients/${patient.id}`);
        for (const r of rows) {
          const row = page.locator(".view .info-row", { hasText: r.dx });
          await row.waitFor();
          const links = await row.locator("a", { hasText: PRINT_REPORT }).evaluateAll((as) => as.map((el) => el.getAttribute("href")));
          expect(links, r.dx).toEqual(r.sealed ? [reportPath(r.id)] : []);
        }
        const target = rows.find((r) => r.status === "draft" && r.sealed)!;
        await page.locator(".view .info-row", { hasText: target.dx }).locator("a", { hasText: PRINT_REPORT }).click();
        await page.waitForURL((u) => u.pathname === reportPath(target.id));
        await page.locator("article.rp").waitFor();
        expect({
          path: new URL(page.url()).pathname,
          "went to the wizard": (await page.evaluate(() => sessionStorage.getItem("pushed") ?? "")).includes("/session?id="),
        }).toEqual({ path: reportPath(target.id), "went to the wizard": false });
      });

      const final = rows.find((r) => r.status === "final" && r.sealed)!;
      await withPage(accounts.owner, async (page) => {
        await stubPrint(page);
        const held: Route[] = [];
        await page.route(
          (url) => /^\/api\/handout\/[^/]+\/logo$/.test(url.pathname),
          (route) => void held.push(route),
        );
        await openReport(page, final.id);
        const button = await hydratedPrintButton(page);
        const completeAtClick = await page.locator(".rp img.clinic-logo").evaluate((img: HTMLImageElement) => img.complete);
        await button.click();
        // Well inside the 3 seconds the button waits.
        await page.waitForTimeout(300);
        const beforeRelease = await prints(page);
        for (const route of held) await route.continue();
        await waitForPrint(page);
        // Time for a second call, by the 3-second timer, to show itself.
        await page.waitForTimeout(3200);
        expect({ completeAtClick, held: held.length > 0, beforeRelease, after: await prints(page) }).toEqual({
          completeAtClick: false,
          held: true,
          beforeRelease: [],
          after: [true],
        });
      });
    },
    TIMEOUT,
  );
});
