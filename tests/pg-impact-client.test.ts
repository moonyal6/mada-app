import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { chromium, type Browser, type Page, type Request, type Route } from "playwright";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  signIn,
  startServer,
  type Server,
  type TestDb,
} from "./pg/harness.mjs";

// T7-T15 of #276 (Impact dashboard screen), part 276-0: the /impact screen in a
// real browser against `next start`, written before the implementation, in a
// separate session, from the approved spec (v2). PR 276-0 ships them with no
// app code, so all of them are red on main by design, until 276a merges: there
// is no /impact page and no nav link to it.
//
// One database, one `next start` and one browser serve the file. Each test has
// its own clinic (rows inserted as admin with SQL) and its own browser
// context. No fixed sleeps. Where a test needs a given answer, /api/impact is
// answered by the test (`page.route`), echoing the requested period.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome, else the file fails. It is never skipped. The tests
// import no app code.

const TIMEOUT = 90_000;
/** The page's first load, and each change after it: short, so a red test fails fast. */
const LOAD = { timeout: 8_000 };
const CARD = { timeout: 3_000 };

// The spec's strings, byte for byte.
const NAV_LABEL = "أرقام العيادة";
const HEADING = "أرقام العيادة";
const PERIOD_TITLE = "الفترة";
const PRESET_30 = "آخر ٣٠ يوماً";
const PRESET_90 = "آخر ٩٠ يوماً";
const PRESET_365 = "آخر ٣٦٥ يوماً";
const FROM = "من";
const TO = "إلى";
const SHOW = "عرض";
const INVALID = "اختر فترة صحيحة لا تتجاوز اليوم ولا تزيد على ٣٦٦ يوماً.";
const LOADING = "جارٍ تحميل الأرقام…";
const LOAD_ERROR = "تعذّر تحميل الأرقام. تحقق من الاتصال وحاول مرة أخرى.";
const RETRY = "إعادة المحاولة";
const NOT_IN_PLAN_TITLE = "أرقام العيادة غير مشمولة في خطتك";
const NOT_IN_PLAN_MESSAGE = "أرقام العيادة غير مشمولة في خطتك الحالية.";
const SUBSCRIPTION_LINK = "عرض الاشتراك والفواتير";
const NOT_ENOUGH_LINE = "لا توجد بيانات كافية";
const NOT_ENOUGH_HINT = "يظهر هذا الرقم عندما يستند إلى ٥ مرضى على الأقل.";
const FOOTNOTE = "تشمل الأرقام أي سجلات تجريبية في العيادة، ولا يمكن التمييز بين ما سجّله المريض وما سجّله غيره عبر رابط النشرة.";
const PRINT = "طباعة / حفظ PDF";

const KEYS = ["sessionsDocumented", "handoutsUsed", "adherence", "painChange"] as const;
type Key = (typeof KEYS)[number];

const TITLES: Record<Key, string> = {
  sessionsDocumented: "الجلسات الموثقة",
  handoutsUsed: "استخدام نشرة التمارين",
  adherence: "الالتزام بالتمارين",
  painChange: "التغير في الألم كما أبلغ عنه المرضى",
};

const DEFINITIONS: Record<Key, string> = {
  sessionsDocumented: "الجلسات التي أُنهي توثيقها خلال الفترة.",
  handoutsUsed:
    "من الجلسات التي أُنهيت خلال الفترة وتضمنت تمارين: نسبة الجلسات التي سُجّل في نشرتها تمرين منجز أو قراءة ألم واحدة على الأقل، من يوم إنهاء الجلسة حتى آخر الفترة.",
  adherence:
    "التمارين المؤشَّر عليها مقسومة على التمارين المتوقعة خلال الفترة. يُتوقع كل تمرين مرة كل يوم من يوم إنهاء الجلسة إلى أن تحل خطة أحدث محلها، ويُحسب اليوم الحالي كاملاً.",
  painChange:
    "للمرضى الذين سجّلوا الألم في يومين مختلفين على الأقل خلال الفترة: قراءة آخر يوم ناقص قراءة أول يوم، ثم متوسط ذلك بينهم. المقياس من ٠ (لا ألم) إلى ١٠، وتُحتسب القراءة من يوم إنهاء جلستها. هذا تغير فيما أبلغ عنه المرضى ولا يبيّن سببه.",
};

let db: TestDb;
let server: Server;
let browser: Browser;
let dataDir: string;

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #276 tests.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

beforeAll(async () => {
  db = await createTestDb();
  dataDir = makeDataDir();
  server = await startServer({ dataDir, env: { DATABASE_URL: db.url } });
  await migrate(server.base);
  browser = await launchBrowser();
}, SERVER_START_MS + 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  await db?.drop();
});

/* ─── Seeding, as admin ────────────────────────────────────────────────── */

const DAY_MS = 86_400_000;

/** The clinicToday() formula, for the instant `ms`. */
function riyadhDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/** The YYYY-MM-DD `days` before `day`. */
const before = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);

/** A new, empty clinic (a trigger adds its trial subscription). */
async function addClinic(tag: string): Promise<{ id: string; name: string }> {
  const id = `${tag}_${randomBytes(4).toString("hex")}`;
  const name = `عيادة الاختبار ${tag}`;
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, name, new Date().toISOString()]);
  return { id, name };
}

const newToken = async (clinicId: string, role: "owner" | "therapist") => (await signIn(server.base, db, { clinicId, role })).token;

type Code = "individual" | "clinic";

/** Makes the plan version 1 of `code` once; an individual plan never has the feature. */
async function ensurePlan(code: Code): Promise<void> {
  const [min, max, allowance, features] = code === "individual" ? [1, 1, 30, []] : [2, 20, null, ["impact_dashboard"]];
  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
       report_allowance_per_seat, features, active, public, created_at)
     VALUES ($1, 1, 'خطة', 'Plan', 10000, $2, $3, $4, $5, true, true, now())
     ON CONFLICT (code, version) DO NOTHING`,
    [code, min, max, allowance, features],
  );
}

/** The founder's hand edit: an active subscription on the plan, cause `founder`, in one transaction as admin. */
async function setPlan(clinicId: string, code: Code): Promise<void> {
  await ensurePlan(code);
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    const r = await client.query(
      `UPDATE subscriptions SET status = 'active', plan_code = $1, plan_version = 1, reason = 'اختبار' WHERE clinic_id = $2`,
      [code, clinicId],
    );
    expect(r.rowCount, `subscription rows of ${clinicId}`).toBe(1);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** A finished session of a new patient, with its ticks ([day, exercise]) and pain readings ([day, value]). */
async function addPatientWithSession(
  clinic: string,
  finishedAt: string,
  exercises: number,
  ticks: [string, number][],
  pains: [string, number][],
): Promise<void> {
  const patient = `p_${randomBytes(6).toString("hex")}`;
  const session = `s_${randomBytes(6).toString("hex")}`;
  await db.query(
    `INSERT INTO patients(id, name, "caseKey", status, "createdAt", clinic_id) VALUES ($1, 'مريض', 'back', 'نشط', $2, $3)`,
    [patient, finishedAt, clinic],
  );
  const selected: Record<string, unknown> = {};
  for (let i = 0; i < exercises; i++) selected[`ex${i}`] = { sets: 1 };
  await db.query(
    `INSERT INTO sessions(id, "patientId", status, "therapistName", date, selected, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id)
     VALUES ($1, $2, 'final', 'معالج', $3, $4, $5, $6, $6, $6, $7)`,
    [session, patient, finishedAt.slice(0, 10), JSON.stringify(selected), `tok_${session}`, finishedAt, clinic],
  );
  for (const [day, exIdx] of ticks) {
    await db.query(`INSERT INTO adherence("sessionId", day, "exIdx", done, "updatedAt", clinic_id) VALUES ($1, $2, $3, 1, $4, $5)`, [
      session,
      day,
      exIdx,
      `${day}T12:00:00.000Z`,
      clinic,
    ]);
  }
  for (const [day, pain] of pains) {
    await db.query(`INSERT INTO pain_logs("sessionId", day, pain, "updatedAt", clinic_id) VALUES ($1, $2, $3, $4, $5)`, [
      session,
      day,
      pain,
      `${day}T12:00:00.000Z`,
      clinic,
    ]);
  }
}

/* ─── Canned answers ───────────────────────────────────────────────────── */

type Period = { from: string | null; to: string | null };
type Numbers = Record<Key, Record<string, unknown>>;

const NOT_ENOUGH = { status: "not_enough_data" };

const OK: Numbers = {
  sessionsDocumented: { status: "ok", sessions: 12, patients: 10 },
  handoutsUsed: { status: "ok", percent: 75, used: 6, sessions: 8, patients: 7 },
  adherence: { status: "ok", percent: 43, checked: 26, expected: 60, patients: 9 },
  painChange: { status: "ok", change: -1.4, patients: 5 },
};

const NONE: Numbers = {
  sessionsDocumented: NOT_ENOUGH,
  handoutsUsed: NOT_ENOUGH,
  adherence: NOT_ENOUGH,
  painChange: NOT_ENOUGH,
};

const periodOf = (route: Route): Period => {
  const q = new URL(route.request().url()).searchParams;
  return { from: q.get("from"), to: q.get("to") };
};

const fulfill = (route: Route, numbers: Numbers) =>
  route.fulfill({ status: 200, json: { period: periodOf(route), minPatients: 5, ...numbers } });

const isImpact = (url: URL) => url.pathname === "/api/impact";

/** Answers every /api/impact request with what `numbers` returns at that moment. */
const serve = (page: Page, numbers: () => Numbers) => page.route(isImpact, (route) => fulfill(route, numbers()));

/** The from/to of every /api/impact request the page makes, in order. */
function recordRequests(page: Page): Period[] {
  const seen: Period[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (isImpact(url)) seen.push({ from: url.searchParams.get("from"), to: url.searchParams.get("to") });
  });
  return seen;
}

/* ─── The page ─────────────────────────────────────────────────────────── */

/** Runs `fn` on a new page of a new context signed in with `token`, and closes the context. */
async function withPage(token: string, fn: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  context.setDefaultTimeout(5_000);
  try {
    await context.addCookies([{ name: "mada_session", value: token, url: server.base }]);
    await fn(await context.newPage());
  } finally {
    await context.close();
  }
}

const root = (page: Page) => page.locator(".impact");
const state = (page: Page, name: string) =>
  page.locator(`.impact[data-impact-state="${name}"], .impact [data-impact-state="${name}"]`);
const cards = (page: Page) => root(page).locator("[data-impact]");
const card = (page: Page, key: Key) => root(page).locator(`[data-impact="${key}"]`);
const text = (page: Page, value: string) => root(page).getByText(value, { exact: true });
const dateInputs = (page: Page) => root(page).locator('input[type="date"]');
const showButton = (page: Page) => root(page).getByRole("button", { name: SHOW, exact: true });
const printButton = (page: Page) => root(page).getByRole("button", { name: PRINT });

async function reaches(page: Page, name: string, label = `state ${name}`): Promise<void> {
  await expect.poll(() => state(page, name).count(), { ...LOAD, message: label }).toBe(1);
}

async function openImpact(page: Page): Promise<void> {
  await page.goto(`${server.base}/impact`);
  await root(page).waitFor(LOAD);
}

/** Fills the two date inputs and presses عرض. */
async function choose(page: Page, from: string, to: string): Promise<void> {
  await dateInputs(page).nth(0).fill(from);
  await dateInputs(page).nth(1).fill(to);
  await showButton(page).click();
}

const squash = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();

/** What one card shows. */
async function readCard(page: Page, key: Key) {
  const hooks = async (hook: string) => (await card(page, key).locator(`[${hook}]`).allTextContents()).map(squash);
  return {
    status: await card(page, key).getAttribute("data-status"),
    title: await card(page, key).getByText(TITLES[key], { exact: true }).count(),
    value: await hooks("data-value"),
    basis: await hooks("data-basis"),
    definition: await hooks("data-definition"),
  };
}

/** A card with a number. */
const shown = (key: Key, value: string, basis: string) => ({
  status: "ok",
  title: 1,
  value: [value],
  basis: [basis],
  definition: [DEFINITIONS[key]],
});

/** The digits of a card outside its definition, and its whole text. */
async function withoutDefinition(page: Page, key: Key) {
  const content = await card(page, key).evaluate((el) => {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll("[data-definition]").forEach((d) => d.remove());
    return copy.textContent ?? "";
  });
  // Latin, Arabic-Indic and extended Arabic-Indic digits.
  return { content, digits: [...new Set(content.match(/[0-9\u0660-\u0669\u06F0-\u06F9]/g) ?? [])] };
}

/** The number of pages of a PDF. */
const pageCount = (pdf: Buffer) => (pdf.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length;

describe("#276 the impact screen (276-0)", () => {
  it(
    "T7: the owner's nav has أرقام العيادة, which opens the page; a therapist's nav has no /impact link",
    async () => {
      const clinic = await addClinic("t7");
      await withPage(await newToken(clinic.id, "owner"), async (page) => {
        await page.goto(`${server.base}/dashboard`);
        const link = page.locator('nav.nav a[href="/impact"]');
        await link.waitFor(CARD);
        expect(squash(await link.textContent())).toBe(NAV_LABEL);
        await link.click();
        await page.waitForURL((u) => u.pathname === "/impact", LOAD);
        await root(page).waitFor(LOAD);
      });
      await withPage(await newToken(clinic.id, "therapist"), async (page) => {
        await page.goto(`${server.base}/dashboard`);
        await page.locator('nav.nav a[href="/followup"]').waitFor(CARD);
        expect(await page.locator('a[href="/impact"]').count(), "a therapist's /impact links").toBe(0);
      });
    },
    TIMEOUT,
  );

  it(
    "T8: four cards with their title, value, basis and definition, with the heading, clinic name, period line and footnote",
    async () => {
      const clinic = await addClinic("t8");
      await withPage(await newToken(clinic.id, "owner"), async (page) => {
        await serve(page, () => OK);
        await openImpact(page);
        await reaches(page, "ready");
        await choose(page, "2026-03-01", "2026-03-10");
        await text(page, "الفترة من ١ مارس ٢٠٢٦ إلى ١٠ مارس ٢٠٢٦").waitFor(CARD);

        expect(await cards(page).count()).toBe(4);
        const got: Record<string, unknown> = {};
        for (const key of KEYS) got[key] = await readCard(page, key);
        expect(got).toStrictEqual({
          sessionsDocumented: shown("sessionsDocumented", "١٢", "عدد المرضى: ١٠"),
          handoutsUsed: shown("handoutsUsed", "٧٥٪", "جلسات استُخدمت نشرتها: ٦ من ٨ · عدد المرضى: ٧"),
          adherence: shown("adherence", "٤٣٪", "تمارين مؤشَّرة: ٢٦ من ٦٠ متوقعة · عدد المرضى: ٩"),
          painChange: shown("painChange", "انخفاض بمقدار ١٫٤", "عدد المرضى: ٥"),
        });

        expect(await root(page).getByRole("heading", { name: HEADING }).count(), "the heading").toBeGreaterThanOrEqual(1);
        expect(await root(page).textContent(), "the clinic's name").toContain(clinic.name);
        expect(await text(page, FOOTNOTE).count(), "the footnote").toBe(1);
      });
    },
    TIMEOUT,
  );

  it(
    "T9: with real data, the screen shows the hand-worked numbers",
    async () => {
      // Five patients, each with a two-exercise session finished two days ago: both
      // exercises ticked that day and one the next, pain 6 then 4. So 5 sessions, all
      // 5 handouts used, 15 ticks of 5 x 2 x 3 days = 30 expected, and pain down 2.
      // Taken again if the Riyadh day changes meanwhile.
      let last = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        const now = Date.now();
        const today = riyadhDay(now);
        const clinic = await addClinic(`t9${attempt}`);
        const finishedAt = new Date(now - 2 * DAY_MS).toISOString();
        const [first, next] = [before(today, 2), before(today, 1)];
        for (let i = 0; i < 5; i++) {
          await addPatientWithSession(
            clinic.id,
            finishedAt,
            2,
            [
              [first, 0],
              [first, 1],
              [next, 0],
            ],
            [
              [first, 6],
              [next, 4],
            ],
          );
        }
        const got: Record<string, unknown> = {};
        await withPage(await newToken(clinic.id, "owner"), async (page) => {
          await openImpact(page);
          await reaches(page, "ready");
          for (const key of KEYS) got[key] = await readCard(page, key);
        });
        if (riyadhDay(Date.now()) !== today) {
          last = `the Riyadh day changed from ${today} during attempt ${attempt}`;
          continue;
        }
        expect(got).toStrictEqual({
          sessionsDocumented: shown("sessionsDocumented", "٥", "عدد المرضى: ٥"),
          handoutsUsed: shown("handoutsUsed", "١٠٠٪", "جلسات استُخدمت نشرتها: ٥ من ٥ · عدد المرضى: ٥"),
          adherence: shown("adherence", "٥٠٪", "تمارين مؤشَّرة: ١٥ من ٣٠ متوقعة · عدد المرضى: ٥"),
          painChange: shown("painChange", "انخفاض بمقدار ٢", "عدد المرضى: ٥"),
        });
        return;
      }
      throw new Error(last);
    },
    TIMEOUT,
  );

  it(
    "T10: not enough data shows no number, alone or beside other cards, and a real zero shows as zero",
    async () => {
      const clinic = await addClinic("t10");
      const zero: Numbers = {
        ...NONE,
        handoutsUsed: { status: "ok", percent: 0, used: 0, sessions: 5, patients: 5 },
        adherence: { status: "ok", percent: 0, checked: 0, expected: 30, patients: 5 },
      };
      let numbers = NONE;
      await withPage(await newToken(clinic.id, "owner"), async (page) => {
        await serve(page, () => numbers);

        const expectNotEnough = async (keys: readonly Key[]) => {
          for (const key of keys) {
            expect(await card(page, key).getAttribute("data-status"), key).toBe("not_enough_data");
            expect(await card(page, key).getByText(TITLES[key], { exact: true }).count(), `${key}: title`).toBe(1);
            expect(await card(page, key).getByText(NOT_ENOUGH_LINE, { exact: true }).count(), `${key}: line`).toBe(1);
            expect(await card(page, key).getByText(NOT_ENOUGH_HINT, { exact: true }).count(), `${key}: hint`).toBe(1);
            expect(await card(page, key).locator("[data-value]").count(), `${key}: values`).toBe(0);
            expect(await card(page, key).locator("[data-definition]").allTextContents(), `${key}: definition`).toEqual([
              DEFINITIONS[key],
            ]);
            const rest = await withoutDefinition(page, key);
            expect(rest.digits, `${key}: digits outside the definition`).toEqual(["٥"]);
            expect(rest.content, `${key}: no zero percent`).not.toContain("٠٪");
          }
        };

        await openImpact(page);
        await reaches(page, "ready");
        expect(await cards(page).count()).toBe(4);
        await expectNotEnough(KEYS);

        numbers = zero;
        await page.reload();
        await reaches(page, "ready");
        await expectNotEnough(["sessionsDocumented", "painChange"]);
        expect(await readCard(page, "handoutsUsed")).toStrictEqual(
          shown("handoutsUsed", "٠٪", "جلسات استُخدمت نشرتها: ٠ من ٥ · عدد المرضى: ٥"),
        );
        expect(await readCard(page, "adherence")).toStrictEqual(
          shown("adherence", "٠٪", "تمارين مؤشَّرة: ٠ من ٣٠ متوقعة · عدد المرضى: ٥"),
        );
      });
    },
    TIMEOUT,
  );

  it(
    "T11: a pain change reads as a fall, a rise or no change, with no claim of cause or improvement and no minus sign",
    async () => {
      const clinic = await addClinic("t11");
      let change = 0;
      await withPage(await newToken(clinic.id, "owner"), async (page) => {
        await serve(page, () => ({ ...OK, painChange: { status: "ok", change, patients: 5 } }));
        await openImpact(page);
        for (const [value, wording] of [
          [-0.6, "انخفاض بمقدار ٠٫٦"],
          [1.2, "ارتفاع بمقدار ١٫٢"],
          [0, "دون تغير"],
          [-2, "انخفاض بمقدار ٢"],
        ] as const) {
          change = value;
          await page.reload();
          await reaches(page, "ready");
          expect((await readCard(page, "painChange")).value, `change ${value}`).toEqual([wording]);
          const all = (await card(page, "painChange").textContent()) ?? "";
          for (const word of ["مدى", "بفضل", "تحسن", "تحسّن"]) expect(all, `change ${value}`).not.toContain(word);
          // Hyphen-minus, the hyphens and dashes, the minus sign and their small and wide forms.
          expect(all, `change ${value}: a minus sign`).not.toMatch(/[\u002D\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/);
        }
      });
    },
    TIMEOUT,
  );

  it(
    "T12: the first request is the last 30 days, presets and custom dates send their period, and an invalid one sends nothing",
    async () => {
      const clinic = await addClinic("t12");
      const token = await newToken(clinic.id, "owner");
      // Taken again if the Riyadh day changes meanwhile.
      let last = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        const today = riyadhDay(Date.now());
        const preset = (days: number) => ({ from: before(today, days - 1), to: today });
        let got: Period[] = [];
        const want = [preset(30), preset(90), preset(365), preset(30), { from: "2026-03-01", to: "2026-03-10" }, preset(90), preset(30)];

        await withPage(token, async (page) => {
          const seen = recordRequests(page);
          got = seen;
          await serve(page, () => OK);
          const sent = (n: number) => expect.poll(() => seen.length, { ...CARD, message: `request ${n}` }).toBeGreaterThanOrEqual(n);
          /** An invalid period: the message, no card and no print button. */
          const expectInvalid = async (label: string) => {
            await reaches(page, "invalid", label);
            expect(await text(page, INVALID).isVisible(), `${label}: the message`).toBe(true);
            expect(await cards(page).count(), `${label}: cards`).toBe(0);
            expect(await printButton(page).count(), `${label}: print buttons`).toBe(0);
          };

          await openImpact(page);
          await reaches(page, "ready");
          expect(await text(page, FROM).count(), FROM).toBe(1);
          expect(await text(page, TO).count(), TO).toBe(1);
          for (const [i, label] of [PRESET_90, PRESET_365, PRESET_30].entries()) {
            await text(page, label).click();
            await sent(i + 2);
            await reaches(page, "ready");
          }
          await choose(page, "2026-03-01", "2026-03-10");
          await sent(5);
          await reaches(page, "ready");

          await choose(page, "2026-03-10", "2026-03-01");
          await expectInvalid("from after to");
          await text(page, PRESET_90).click();
          await sent(6);
          await reaches(page, "ready");
          expect(await printButton(page).count(), "the print button is back").toBe(1);

          await choose(page, "", "2026-03-10");
          await expectInvalid("an empty date");
          await text(page, PRESET_30).click();
          await sent(7);
          await reaches(page, "ready");
        });
        if (riyadhDay(Date.now()) !== today) {
          last = `the Riyadh day changed from ${today} during attempt ${attempt}`;
          continue;
        }
        expect(got).toEqual(want);
        return;
      }
      throw new Error(last);
    },
    TIMEOUT,
  );

  it(
    "T13: loading shows no old numbers, a failure offers a retry that recovers, and a late older answer is ignored",
    async () => {
      const clinic = await addClinic("t13");
      const answer = (route: Route, sessions: number) =>
        fulfill(route, { ...OK, sessionsDocumented: { status: "ok", sessions, patients: 5 } });
      let mode: number | "hold" | "500" | "abort" = 11;
      const held: Route[] = [];

      await withPage(await newToken(clinic.id, "owner"), async (page) => {
        await page.route(isImpact, async (route) => {
          if (mode === "hold") held.push(route);
          else if (mode === "500") await route.fulfill({ status: 500, json: { error: "server_error" } });
          else if (mode === "abort") await route.abort();
          else await answer(route, mode);
        });
        const sessions = async (value: string, label: string) => {
          await reaches(page, "ready", label);
          expect((await readCard(page, "sessionsDocumented")).value, label).toEqual([value]);
        };
        const heldCount = (n: number) => expect.poll(() => held.length, { ...CARD, message: `held request ${n}` }).toBe(n);
        const failedThenRetried = async (label: string, value: number, shownValue: string) => {
          await reaches(page, "error", label);
          expect(await text(page, LOAD_ERROR).isVisible(), `${label}: the message`).toBe(true);
          expect(await cards(page).count(), `${label}: cards`).toBe(0);
          mode = value;
          await root(page).getByRole("button", { name: RETRY, exact: true }).click();
          await sessions(shownValue, `${label}: after the retry`);
        };

        await openImpact(page);
        await sessions("١١", "the first answer");

        mode = "hold";
        await text(page, PRESET_90).click();
        await heldCount(1);
        await reaches(page, "loading");
        expect(await text(page, LOADING).isVisible(), "the loading text").toBe(true);
        expect(await cards(page).count(), "cards while loading").toBe(0);
        expect(await printButton(page).count(), "print buttons while loading").toBe(0);
        await answer(held[0], 22);
        await sessions("٢٢", "the held answer");

        mode = "500";
        await text(page, PRESET_365).click();
        await failedThenRetried("a 500", 23, "٢٣");

        mode = "abort";
        await text(page, PRESET_30).click();
        await failedThenRetried("an aborted request", 24, "٢٤");

        mode = "hold";
        await text(page, PRESET_90).click();
        await heldCount(2);
        const older: Request = held[1].request();
        // Over when the answer has arrived, or when the page has already given the request up.
        const over = new Promise<void>((done) => {
          const settle = (r: Request) => {
            if (r === older) done();
          };
          page.on("requestfinished", settle);
          page.on("requestfailed", settle);
        });
        mode = 44;
        await text(page, PRESET_365).click();
        await sessions("٤٤", "the newer answer");
        await answer(held[1], 33).catch(() => {});
        await over;
        // Lets the page read the answer and draw.
        await page.evaluate(
          () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 0)))),
        );
        await sessions("٤٤", "after the older answer arrived");
      });
    },
    TIMEOUT,
  );

  it(
    "T14: a not-in-plan owner gets the card and no request, and a plan changed after load shows it on the next period choice",
    async () => {
      const expectNotInPlan = async (page: Page) => {
        await reaches(page, "not-in-plan");
        expect(await text(page, NOT_IN_PLAN_TITLE).isVisible(), "the title").toBe(true);
        expect(await text(page, NOT_IN_PLAN_MESSAGE).isVisible(), "the message").toBe(true);
        const link = root(page).getByRole("link", { name: SUBSCRIPTION_LINK, exact: true });
        expect(await link.getAttribute("href")).toBe("/subscription");
        expect(await cards(page).count(), "cards").toBe(0);
        expect(await printButton(page).count(), "print buttons").toBe(0);
      };

      const refused = await addClinic("t14");
      await setPlan(refused.id, "individual");
      await withPage(await newToken(refused.id, "owner"), async (page) => {
        const seen = recordRequests(page);
        await openImpact(page);
        await expectNotInPlan(page);
        await page.waitForLoadState("networkidle");
        expect(seen, "/api/impact requests").toEqual([]);
      });

      const changed = await addClinic("t14b");
      await setPlan(changed.id, "clinic");
      await withPage(await newToken(changed.id, "owner"), async (page) => {
        await openImpact(page);
        await reaches(page, "ready");
        expect(await cards(page).count(), "cards while included").toBe(4);
        await setPlan(changed.id, "individual");
        await text(page, PRESET_90).click();
        await expectNotInPlan(page);
      });
    },
    TIMEOUT,
  );

  it(
    "T15: printing hides the chrome, controls and trial banner and fits one A4 page, and 390px has no sideways scroll",
    async () => {
      const clinic = await addClinic("t15");
      let numbers = OK;
      await withPage(await newToken(clinic.id, "owner"), async (page) => {
        await serve(page, () => numbers);
        await openImpact(page);

        const hidden = () => ({
          ".side": page.locator(".side"),
          ".topbar": page.locator(".topbar"),
          "the period title": text(page, PERIOD_TITLE),
          [PRESET_30]: text(page, PRESET_30),
          [PRESET_90]: text(page, PRESET_90),
          [PRESET_365]: text(page, PRESET_365),
          "the from date": dateInputs(page).nth(0),
          "the to date": dateInputs(page).nth(1),
          [SHOW]: showButton(page),
          [PRINT]: printButton(page),
          "the trial banner": page.locator("[data-trial-banner]"),
        });
        const printed = () => ({
          heading: root(page).getByRole("heading", { name: HEADING }).first(),
          "the period line": root(page).getByText(/^\s*الفترة من /),
          ...Object.fromEntries(KEYS.map((k) => [k, card(page, k)])),
          "the footnote": text(page, FOOTNOTE),
        });
        const visibility = async (locators: Record<string, ReturnType<typeof text>>) => {
          const out: Record<string, boolean> = {};
          for (const [name, locator] of Object.entries(locators)) out[name] = await locator.isVisible();
          return out;
        };
        const all = (locators: object, value: boolean) => Object.fromEntries(Object.keys(locators).map((k) => [k, value]));

        for (const [label, answer] of [
          ["all four ok", OK],
          ["all four not enough", NONE],
        ] as const) {
          numbers = answer;
          await page.emulateMedia({ media: "screen" });
          await page.reload();
          await reaches(page, "ready", label);
          expect(await visibility(hidden()), `${label}: on screen`).toEqual(all(hidden(), true));

          await page.emulateMedia({ media: "print" });
          expect(await visibility(hidden()), `${label}: hidden in print`).toEqual(all(hidden(), false));
          expect(await visibility(printed()), `${label}: printed`).toEqual(all(printed(), true));
          const pdf = await page.pdf({ format: "A4", margin: { top: "15mm", bottom: "15mm", left: "15mm", right: "15mm" } });
          expect(pageCount(pdf), `${label}: pages`).toBe(1);
        }

        await page.emulateMedia({ media: "screen" });
        await page.setViewportSize({ width: 390, height: 844 });
        numbers = OK;
        await page.reload();
        await reaches(page, "ready", "at 390px");
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
          "sideways scroll at 390px",
        ).toBeLessThanOrEqual(0);
      });
    },
    TIMEOUT,
  );
});
