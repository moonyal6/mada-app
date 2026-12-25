import { rmSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, signIn, startServer, type Server, type TestDb } from "./pg/harness.mjs";

// T1–T11 of #277 (tablet layout for every clinic screen), in a real browser
// against `next start` on a fresh database, written before the implementation,
// in a separate session, from the approved spec (v2). PR 277-0 ships it with no
// app code, so T1 and T3–T9 are red on main by design, until 277a merges. T2
// (the detectors), T10 (mouse) and T11 (phone) are controls and green.
//
// One database, one server and one browser for the file. Each group of page
// loads runs once, on the first test that asks for it, and is shared: T1, T4,
// T5 and T9 read the same loads. `hasTouch` with `isMobile` is what makes
// `(pointer:coarse)` match and the viewport meta count.
//
// The server has a placeholder OPENAI_API_KEY so that the consent dialog opens;
// nothing is recorded or uploaded. Every id this file inserts starts `tab_`.
//
// The browser: playwright's bundled Chromium, else the installed Google Chrome,
// else the tests fail with both errors. They are never skipped.

const TIMEOUT = SERVER_START_MS + 180_000;
const PARALLEL = 6;
const PAGE_TIMEOUT = 8_000;

type Size = readonly [number, number];
const TABLETS: readonly Size[] = [[744, 1133], [1024, 1366], [1133, 744], [1366, 1024]];
/** The same widths with the height a keyboard leaves. */
const REDUCED: readonly Size[] = [[744, 600], [1024, 700], [1133, 400], [1366, 500]];
const MENU_MAX_WIDTH = 860;

/** The only targets allowed under 44px; the label around each must be 44px. */
const EXEMPT = 'input[type="checkbox"], input[type="radio"]';
const TARGETS = 'button, a[href], input:not([type="hidden"]), select, textarea, .wiz-step, .tbl-row.clickable, .ex-top, .info-row[style*="cursor"]';

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const SECRET = "s".repeat(40);

const PATIENT_SPACED = "عبدالرحمن بن عبدالعزيز بن محمد بن إبراهيم بن سليمان بن عبدالمحسن الشهراني القحطاني".slice(0, 80);
const PATIENT_UNBROKEN = "عبدالرحمن".repeat(8).slice(0, 60);
const STAFF_SPACED = "عبدالمجيد بن عبدالإله بن عبدالرؤوف بن عبداللطيف بن عبدالوهاب بن صالح المطيري العتيبي".slice(0, 80);
const STAFF_UNBROKEN = "عبدالمجيد".repeat(8).slice(0, 60);
const LONG_EMAIL = (n: number) => `${"therapist".repeat(6)}${n}@${"clinicdomain".repeat(3)}.example.test`;
const REPORT = "## التقييم\n\nنص تجريبي للتقرير.\n\n## الخطة\n\n- بند أول\n- بند ثان\n";
const LONG_REPORT = `## ${"التقييمالسريري".repeat(5)}\n\n${"نصتجريبيمتصل".repeat(8)}\n\n${PATIENT_SPACED} ${STAFF_SPACED}\n\n- ${"x".repeat(90)}\n`;
const SELECTED = JSON.stringify({
  "case-back-0": { ar: "إمالة الحوض", en: "Pelvic Tilt", desc: "وصف تجريبي.", url: "https://www.youtube.com/watch?v=2oDtowdT9-8", image: "/exercises/back-pelvic-tilt.svg", source: "case" },
  "add-1": { ar: "تمرين مضاف", en: "Added", desc: "وصف تجريبي.", url: "", source: "added" },
});

/* ─── Seeding ──────────────────────────────────────────────────────────── */

type Login = { cookie: string; token: string; staffId: string };

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #277 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

async function founder(db: TestDb, clinicId: string, set: string) {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET reason = 'اختبار', ${set} WHERE clinic_id = $1`, [clinicId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

async function api(server: Server, urlPath: string, o: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}, method = "POST") {
  const headers: Record<string, string> = { ...o.headers };
  if (o.cookie) headers.cookie = o.cookie;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(server.base + urlPath, {
    method,
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status >= 400) throw new Error(`${method} ${urlPath}: ${res.status} ${text.slice(0, 200)}`);
  return (res.headers.get("content-type") ?? "").includes("application/json") ? (JSON.parse(text) as Record<string, unknown>) : {};
}

async function addClinic(db: TestDb, id: string, name: string) {
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [id, name, CREATED_AT]);
}

async function account(server: Server, db: TestDb, clinicId: string, role: "owner" | "therapist", name: string, email?: string): Promise<Login> {
  const login = await signIn(server.base, db, { clinicId, role });
  await db.query(`UPDATE staff SET name = $2, email = COALESCE($3, email) WHERE id = $1`, [login.staffId, name, email ?? null]);
  return login;
}

async function addPatient(db: TestDb, clinic: string, id: string, name: string) {
  await db.query(
    `INSERT INTO patients(id, name, phone, "fileNo", age, sex, "caseKey", status, "createdAt", clinic_id)
     VALUES ($1, $2, '+966500000000', $3, 40, 'ذكر', 'back', 'نشط', $4, $5)`,
    [id, name, id.slice(-3), new Date().toISOString(), clinic],
  );
}

async function addSession(db: TestDb, clinic: string, id: string, patient: string, o: { final?: boolean; therapist: string; report: string }) {
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO sessions(id, "patientId", status, "therapistName", date, selected, "suggestedDx", report, sealed, "sealDate",
                          "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, $14)`,
    [id, patient, o.final ? "final" : "draft", o.therapist, now.slice(0, 10), SELECTED, JSON.stringify(["انطباع مقترح للمراجعة"]), o.report,
      o.final ? 1 : 0, o.final ? "١ ديسمبر ٢٠٢٦" : "", `${id}_token`, now, o.final ? now : null, clinic],
  );
}

type World = {
  server: Server;
  browser: Browser;
  paid: Login;
  trial: Login;
  due: Login;
  readOnly: Login;
  longSpaced: Login;
  longUnbroken: Login;
};

const cleanups: (() => unknown)[] = [];

async function buildWorld(): Promise<World> {
  const db = await createTestDb();
  cleanups.push(db.drop);
  const dataDir = makeDataDir();
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = await startServer({
    dataDir,
    env: {
      DATABASE_URL: db.url,
      MADA_PAYMENTS: "fake",
      RAILWAY_ENVIRONMENT_NAME: "",
      MADA_RENEWALS_SECRET: SECRET,
      OPENAI_API_KEY: "placeholder",
    },
  });
  cleanups.push(server.stop);
  await migrate(server.base);

  await db.query(
    `INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats,
                       report_allowance_per_seat, features, active, public, created_at)
     VALUES ('individual', 1, 'الفردي', 'Individual', 20000, 1, 1, 30, '{}', true, true, $1),
            ('clinic', 1, 'العيادة', 'Clinic', 15000, 2, 10, NULL, ARRAY['impact_dashboard']::text[], true, true, $1)`,
    [CREATED_AT],
  );

  /** A clinic that pays through checkout for 3 seats. */
  const payClinic = async (id: string, name: string) => {
    await addClinic(db, id, name);
    const owner = await account(server, db, id, "owner", "عبدالله بن محمد الشهراني");
    const started = await api(server, "/api/subscription/checkout", { cookie: owner.cookie, body: { planCode: "clinic", seats: 3 } });
    const payId = new URL(String(started.redirectUrl)).searchParams.get("id") ?? "";
    await api(server, "/api/payments/simulate", { cookie: owner.cookie, body: { action: "complete", paymentId: payId, outcome: "succeed" } });
    await api(server, `/api/subscription/checkout/return?id=${encodeURIComponent(payId)}`, {}, "GET");
    await api(server, "/api/payments/simulate", { cookie: owner.cookie, body: { action: "webhooks" } });
    return owner;
  };

  // A paid clinic with patients, a draft, approved sessions and both kinds of staff row.
  const paid = await payClinic("tab_paid", "عيادة النخبة للعلاج الطبيعي والتأهيل");
  await account(server, db, "tab_paid", "therapist", "سارة القحطاني");
  const off = await account(server, db, "tab_paid", "therapist", "نورة العتيبي");
  await api(server, `/api/staff/${off.staffId}/deactivate`, { cookie: paid.cookie });
  await addPatient(db, "tab_paid", "tab_p1", "محمد بن عبدالله الدوسري");
  await addPatient(db, "tab_paid", "tab_p2", "فاطمة الزهراني");
  await addSession(db, "tab_paid", "tab_draft", "tab_p1", { therapist: "سارة القحطاني", report: REPORT });
  await addSession(db, "tab_paid", "tab_final", "tab_p1", { final: true, therapist: "سارة القحطاني", report: REPORT });
  await addSession(db, "tab_paid", "tab_final2", "tab_p2", { final: true, therapist: "سارة القحطاني", report: REPORT });

  // A new clinic is on trial: empty dashboard, checkout form, trial banner.
  await addClinic(db, "tab_trial", "عيادة جديدة");
  const trial = await account(server, db, "tab_trial", "owner", "خالد المطيري");

  // Past due: paid, the period ended 2 days ago, the renewal declined once.
  const due = await payClinic("tab_due", "عيادة متأخرة");
  const midnight = `(((now() AT TIME ZONE 'Asia/Riyadh')::date::timestamp AT TIME ZONE 'Asia/Riyadh') - interval '2 days')`;
  await founder(db, "tab_due", `current_period_start = (${midnight} - interval '1 month'), current_period_end = ${midnight}`);
  await api(server, "/api/payments/simulate", { cookie: due.cookie, body: { action: "charge_outcomes", outcomes: ["decline"] } });
  await api(server, "/api/payments/renewals", { headers: { authorization: `Bearer ${SECRET}` } });
  await api(server, "/api/payments/simulate", { cookie: due.cookie, body: { action: "webhooks" } });
  const status = (await db.query(`SELECT status FROM subscriptions WHERE clinic_id = 'tab_due'`))[0].status;
  if (status !== "past_due") throw new Error(`tab_due is ${status}, not past_due`);

  await addClinic(db, "tab_ro", "عيادة للقراءة فقط");
  const readOnly = await account(server, db, "tab_ro", "owner", "ريم الحربي");
  await founder(db, "tab_ro", `status = 'read_only'`);

  // Long names, emails and report text.
  await addClinic(db, "tab_long", "عيادة الأسماء الطويلة");
  await founder(db, "tab_long", `status = 'comped', seats = 10, current_period_end = NULL`);
  const longSpaced = await account(server, db, "tab_long", "owner", STAFF_SPACED, LONG_EMAIL(1));
  const longUnbroken = await account(server, db, "tab_long", "owner", STAFF_UNBROKEN, LONG_EMAIL(2));
  const therapists: [string, boolean][] = [[STAFF_SPACED, true], [STAFF_UNBROKEN, true], [STAFF_SPACED, false], [STAFF_UNBROKEN, false]];
  for (const [i, [name, active]] of therapists.entries()) {
    const t = await account(server, db, "tab_long", "therapist", name, LONG_EMAIL(3 + i));
    if (!active) await api(server, `/api/staff/${t.staffId}/deactivate`, { cookie: longSpaced.cookie });
  }
  for (const [kind, patient, therapist] of [["spaced", PATIENT_SPACED, STAFF_SPACED], ["unbroken", PATIENT_UNBROKEN, STAFF_UNBROKEN]]) {
    await addPatient(db, "tab_long", `tab_p_${kind}`, patient);
    await addSession(db, "tab_long", `tab_draft_${kind}`, `tab_p_${kind}`, { therapist, report: LONG_REPORT });
    await addSession(db, "tab_long", `tab_final_${kind}`, `tab_p_${kind}`, { final: true, therapist, report: LONG_REPORT });
  }

  const browser = await launchBrowser();
  cleanups.push(() => browser.close());
  return { server, browser, paid, trial, due, readOnly, longSpaced, longUnbroken };
}

/** Runs `make` once, on first use; every later call gets the same promise. */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= make());
}

const world = once(buildWorld);

afterAll(async () => {
  await world().catch(() => {});
  for (const c of cleanups.reverse()) await c();
}, TIMEOUT);

/* ─── Screens ──────────────────────────────────────────────────────────── */

type Screen = {
  name: string;
  url: string;
  token: string | null;
  /** Gets the screen into its state; ends by waiting for an element only that state has. */
  ready: (page: Page) => Promise<unknown>;
  sizes?: readonly Size[];
};

const see = (page: Page, selector: string) => page.locator(selector).first().waitFor();
/** The sidebar's count is filled by a client fetch, so its presence means the page is hydrated. */
const hydrated = (page: Page) => page.locator(".nav-item .count").first().waitFor({ state: "attached" });

const shows = (...selectors: string[]) => async (page: Page) => {
  await hydrated(page);
  for (const s of selectors) await see(page, s);
};
const clicks = (before: string, click: string, after: string) => async (page: Page) => {
  await shows(before)(page);
  await page.locator(click).first().click();
  await see(page, after);
};
const step = (n: number, after: string) => async (page: Page) => {
  // Dispatched, not aimed: on main the header row overflows at phone width and a neighbour can sit over a step.
  await page.locator(".wiz-step").nth(n).dispatchEvent("click");
  await see(page, `.wiz-step.on:nth-child(${n + 1})`);
  await see(page, after);
};
const openMenu = async (page: Page) => {
  await hydrated(page);
  await page.locator(".menu-btn").click();
  await see(page, ".side.show");
};
const MENU_SIZES = TABLETS.filter(([w]) => w <= MENU_MAX_WIDTH);

const STEP_1 = step(0, ".voice .stt-pick select");
const STEP_2 = step(1, '.ex-top input[type="text"]');
const STEP_3 = step(2, ".report-draft .rf .btn-gold");
const STEP_4 = step(3, ".handout .ho-link");
const PATIENTS_DRAWER = clicks(".tbl-row.clickable", ".toolbar .btn-primary", ".drawer.show textarea");
const STAFF_DRAWER = clicks(".tbl-row .nm", ".toolbar .btn-primary", ".drawer.show #staff-name");
const CONSENT = async (page: Page) => {
  await STEP_1(page);
  await page.locator(".voice .mic").click();
  await see(page, ".modal .consent-check");
};
const MANUAL_REPORT = async (page: Page) => {
  await STEP_3(page);
  await page.locator(".card > .mode-toggle button").nth(1).click();
  await see(page, ".paste-flag");
};
const EDIT_REPORT = async (page: Page) => {
  await STEP_3(page);
  await page.locator(".report-draft .mode-toggle button", { hasText: "تحرير" }).click();
  await see(page, ".report-draft textarea");
};

/** The clinic routes' screens, under the (clinic) layout. */
function clinicScreens(w: World): Screen[] {
  const paid = w.paid.token;
  const s = (name: string, url: string, ready: Screen["ready"], token = paid, sizes?: readonly Size[]): Screen => ({ name, url, ready, token, sizes });
  const draft = "/session?id=tab_draft";
  return [
    s("dashboard-empty", "/dashboard", shows("[data-first-run]", "[data-trial-owner] a"), w.trial.token),
    s("dashboard", "/dashboard", shows(".info-row a")),
    s("patients", "/patients", shows(".tbl-row.clickable")),
    s("patients-drawer", "/patients", PATIENTS_DRAWER),
    s("patient-file", "/patients/tab_p1", shows('.info-row[style*="cursor"]', 'a[href="/report/tab_final"]')),
    s("audit", "/patients/tab_p1/audit", shows(".tbl-row:not(.head)")),
    s("session-1", draft, STEP_1),
    s("session-2", draft, STEP_2),
    s("session-3", draft, STEP_3),
    s("session-3-manual", draft, MANUAL_REPORT),
    s("session-3-edit", draft, EDIT_REPORT),
    s("session-4", draft, STEP_4),
    s("consent-modal", draft, CONSENT),
    s("followup", "/followup", shows(".tbl-row.clickable")),
    s("impact", "/impact", shows('[data-impact-state="ready"]')),
    s("staff", "/staff", shows(".tbl-row .btn-danger", ".tbl-row .cell-actions .btn-ghost")),
    s("staff-drawer", "/staff", STAFF_DRAWER),
    s("staff-deactivate-modal", "/staff", clicks(".tbl-row .btn-danger", ".tbl-row .btn-danger", ".modal .actions")),
    s("staff-reactivate-modal", "/staff", clicks(".tbl-row .cell-actions .btn-ghost", ".tbl-row .cell-actions .btn-ghost", ".modal .actions")),
    s("settings", "/settings", shows("#clinic-name")),
    s("subscription-active", "/subscription", shows("[data-change-submit]", "[data-cancel-submit]", "a[data-download]")),
    s("subscription-cancel-confirm", "/subscription", clicks("[data-cancel-submit]", "[data-cancel-submit]", "[data-cancel-confirm]")),
    s("subscription-checkout", "/subscription", shows('[data-billing="checkout-total"]', "[data-trial-owner] a"), w.trial.token),
    s("subscription-past-due", "/subscription", shows("[data-pay-due-button]", "[data-past-due-owner] a"), w.due.token),
    s("subscription-read-only", "/subscription", shows("[data-read-only-owner] a"), w.readOnly.token),
    s("dashboard-past-due", "/dashboard", shows("[data-past-due-owner] a"), w.due.token),
    s("dashboard-read-only", "/dashboard", shows("[data-read-only-owner] a"), w.readOnly.token),
    s("menu-open", "/dashboard", openMenu, paid, MENU_SIZES),
  ];
}

function reportScreens(w: World): Screen[] {
  return [
    { name: "report-approved", url: "/report/tab_final", token: w.paid.token, ready: (p) => see(p, ".rp-body") },
    { name: "report-unapproved", url: "/report/tab_draft", token: w.paid.token, ready: (p) => see(p, ".rp-wrap a.btn") },
  ];
}

function longScreens(w: World): Screen[] {
  const spaced = w.longSpaced.token;
  const unbroken = w.longUnbroken.token;
  const s = (name: string, url: string, ready: Screen["ready"], token = unbroken, sizes?: readonly Size[]): Screen => ({ name, url, ready, token, sizes });
  const perKind = (["spaced", "unbroken"] as const).flatMap((kind) => {
    const token = kind === "spaced" ? spaced : unbroken;
    const draft = `/session?id=tab_draft_${kind}`;
    return [
      s(`long-${kind}-dashboard`, "/dashboard", shows(".info-row a"), token),
      s(`long-${kind}-patient-file`, `/patients/tab_p_${kind}`, shows('.info-row[style*="cursor"]'), token),
      s(`long-${kind}-audit`, `/patients/tab_p_${kind}/audit`, shows(".tbl-row:not(.head)"), token),
      s(`long-${kind}-session-1`, draft, STEP_1, token),
      s(`long-${kind}-session-2`, draft, STEP_2, token),
      s(`long-${kind}-session-3`, draft, STEP_3, token),
      s(`long-${kind}-handout`, draft, STEP_4, token),
      s(`long-${kind}-report`, `/report/tab_final_${kind}`, (p) => see(p, ".rp-body"), token),
      s(`long-${kind}-menu-open`, "/dashboard", openMenu, token, MENU_SIZES),
    ];
  });
  // Each therapist name has one active row and one deactivated one, so each modal is opened for both.
  const modals = [0, 1].flatMap((i) => [
    s(`long-deactivate-modal-${i + 1}`, "/staff", async (p) => {
      await shows(".tbl-row .btn-danger")(p);
      await p.locator(".tbl-row .btn-danger").nth(i).click();
      await see(p, ".modal .actions");
    }),
    s(`long-reactivate-modal-${i + 1}`, "/staff", async (p) => {
      await shows(".tbl-row .cell-actions .btn-ghost")(p);
      await p.locator(".tbl-row .cell-actions .btn-ghost").nth(i).click();
      await see(p, ".modal .actions");
    }),
  ]);
  return [
    ...perKind,
    ...modals,
    s("long-patients", "/patients", shows(".tbl-row.clickable")),
    s("long-followup", "/followup", shows(".tbl-row.clickable")),
    s("long-impact", "/impact", shows('[data-impact-state="ready"]')),
    s("long-staff", "/staff", shows(".tbl-row .btn-danger"), spaced),
    s("long-settings", "/settings", shows("#clinic-name")),
  ];
}

/* ─── Loading ──────────────────────────────────────────────────────────── */

type Device = "touch" | "mouse";

/**
 * One context per viewport, account and device, so its pages share the HTTP
 * cache: a new context for every load took a third longer. Closing the browser
 * closes them.
 */
const contexts = new Map<string, Promise<BrowserContext>>();

async function makeContext(w: World, size: Size, token: string | null, device: Device): Promise<BrowserContext> {
  const ctx = await w.browser.newContext({
    viewport: { width: size[0], height: size[1] },
    hasTouch: device === "touch",
    isMobile: device === "touch",
    reducedMotion: "reduce",
  });
  if (token) await ctx.addCookies([{ name: "mada_session", value: token, url: w.server.base }]);
  return ctx;
}

/** A new page for one load, closed afterwards. */
async function withPage<T>(w: World, size: Size, token: string | null, device: Device, fn: (page: Page) => Promise<T>): Promise<T> {
  const key = `${size.join("x")} ${device} ${token}`;
  let ctx = contexts.get(key);
  if (!ctx) contexts.set(key, (ctx = makeContext(w, size, token, device)));
  const page = await (await ctx).newPage();
  try {
    page.setDefaultTimeout(PAGE_TIMEOUT);
    return await fn(page);
  } finally {
    await page.close();
  }
}

async function open(w: World, page: Page, screen: Screen) {
  await page.goto(w.server.base + screen.url);
  await screen.ready(page);
}

type Loaded<T> = { where: string; screen: string; value?: T; error?: string };

/** Loads every screen at every size, `PARALLEL` at a time, and takes `take` from each. */
async function loadAll<T>(w: World, screens: Screen[], sizes: readonly Size[], take: (page: Page, size: Size) => Promise<T>, device: Device = "touch"): Promise<Loaded<T>[]> {
  const jobs = screens.flatMap((screen) => (screen.sizes && sizes === TABLETS ? screen.sizes : sizes).map((size) => ({ screen, size })));
  const out: Loaded<T>[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (next < jobs.length) {
        const { screen, size } = jobs[next++];
        const where = `${screen.name} @ ${size[0]}x${size[1]}`;
        try {
          const value = await withPage(w, size, screen.token, device, async (page) => {
            await open(w, page, screen);
            return take(page, size);
          });
          out.push({ where, screen: screen.name, value });
        } catch (e) {
          out.push({ where, screen: screen.name, error: (e as Error).message.split("\n").slice(0, 4).join(" | ") });
        }
      }
    }),
  );
  return out.sort((a, b) => a.where.localeCompare(b.where));
}

/** The loaded values; fails, naming each screen, when any did not load. */
function values<T>(loads: Loaded<T>[]): { where: string; screen: string; value: T }[] {
  const errors = loads.filter((l) => l.error !== undefined).map((l) => `${l.where}: ${l.error}`);
  expect(errors.length, `screens that did not load:\n${errors.join("\n")}`).toBe(0);
  return loads as { where: string; screen: string; value: T }[];
}

/** One line per finding, with every screen and viewport it was found on. */
function report(found: { where: string; what: string }[]): string {
  const by = new Map<string, string[]>();
  for (const f of found) by.set(f.what, [...(by.get(f.what) ?? []), f.where]);
  return [...by].map(([what, where]) => `${what}\n    on ${where.join(", ")}`).join("\n");
}
const none = (title: string, found: { where: string; what: string }[]) => expect(found.length, `${title}:\n${report(found)}`).toBe(0);

/* ─── Measuring ────────────────────────────────────────────────────────── */

type Measure = {
  overflow: string[];
  outside: string[];
  truncated: string[];
  sideways: string[];
  targets: number;
  draftRows: number;
  small: string[];
  fields: { element: string; size: number; kind: string }[];
  meta: string;
};

function measure(page: Page, width: number): Promise<Measure> {
  return page.evaluate(
    ({ width, TARGETS, EXEMPT }) => {
      const root = document.documentElement;
      const describe = (e: Element) => {
        const cls = [...e.classList].map((c) => `.${c}`).join("");
        const text = (e.getAttribute("aria-label") ?? e.getAttribute("placeholder") ?? e.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24);
        return `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ""}${cls} "${text}"`;
      };
      const side = document.querySelector(".side");
      const sideClosed = !!side && getComputedStyle(side).position === "fixed" && !side.classList.contains("show");
      const closed = (e: Element) => !!e.closest(".drawer:not(.show)") || (sideClosed && side.contains(e));
      const visible = (e: Element) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      };
      const all = [...document.body.querySelectorAll("*")].filter((e) => !closed(e) && visible(e));
      const scrolls = (e: Element) => ["auto", "scroll"].includes(getComputedStyle(e).overflowX);
      /** The only elements allowed to scroll sideways: the staff and audit tables, and the report package. */
      const allowed = (e: Element) => e.matches(".tbl, .pkg") && scrolls(e);
      const inAllowed = (e: Element) => {
        for (let p = e.parentElement; p; p = p.parentElement) if (allowed(p)) return true;
        return false;
      };
      const wider = (e: Element) => e.scrollWidth > e.clientWidth + 1;
      const sizes = (e: Element) => `content ${e.scrollWidth}px in ${e.clientWidth}px`;

      const overflow = root.scrollWidth > width ? [`the document scrolls sideways: scrollWidth ${root.scrollWidth}px at width ${width}px`] : [];
      const outside = all
        .filter((e) => !inAllowed(e))
        .filter((e) => e.getBoundingClientRect().right > width + 0.5 || e.getBoundingClientRect().left < -0.5)
        .map((e) => `${describe(e)} is outside: ${Math.round(e.getBoundingClientRect().left)}..${Math.round(e.getBoundingClientRect().right)}px at width ${width}px`);
      // An input or select scrolls its own value natively, whatever the CSS; it is not counted.
      const truncated = all
        .filter((e) => !e.matches("input, select") && ["hidden", "clip"].includes(getComputedStyle(e).overflowX) && e.clientWidth > 0 && wider(e))
        .map((e) => `${describe(e)} truncates: ${sizes(e)}`);
      const sideways = all
        .filter((e) => !e.matches("input, select") && !allowed(e) && (scrolls(e) || e.matches(".side, .drawer")) && wider(e))
        .map((e) => `${describe(e)} overflows sideways: ${sizes(e)}`);

      const small: string[] = [];
      let targets = 0;
      for (const e of all.filter((x) => x.matches(TARGETS))) {
        targets++;
        const exempt = e.matches(EXEMPT);
        const box = exempt ? e.closest("label") : e;
        if (!box) {
          small.push(`${describe(e)} is exempt but has no wrapping label`);
          continue;
        }
        const r = box.getBoundingClientRect();
        if (r.width < 43.5 || r.height < 43.5) {
          small.push(`${describe(box)}${exempt ? " (label of a checkbox or radio)" : ""} is ${Math.round(r.width)}x${Math.round(r.height)}px, under 44x44`);
        }
      }
      const fields = all
        .filter((e) => e.matches('input:not([type="hidden"]), select, textarea'))
        .map((e) => ({
          element: describe(e),
          size: parseFloat(getComputedStyle(e).fontSize),
          kind: e.closest(".stt-pick") ? "stt-select" : e.closest(".ex-top") && e.matches('input[type="text"]') ? "video-url" : "other",
        }));
      const meta = [...document.querySelectorAll('meta[name="viewport"]')].map((m) => m.getAttribute("content") ?? "").join(" | ");
      return { overflow, outside, truncated, sideways, targets, draftRows: document.querySelectorAll('.info-row[style*="cursor"]').length, small, fields, meta };
    },
    { width, TARGETS, EXEMPT },
  );
}

const layoutFindings = (m: Measure) => [...m.overflow, ...m.outside, ...m.truncated, ...m.sideways];
const findings = <T>(loads: { where: string; value: T }[], pick: (v: T) => string[]) =>
  loads.flatMap((l) => pick(l.value).map((what) => ({ where: l.where, what })));

const take = (page: Page, size: Size) => measure(page, size[0]);
const plain = once(async () => {
  const w = await world();
  return loadAll(w, [...clinicScreens(w), ...reportScreens(w)], TABLETS, take);
});
const long = once(async () => {
  const w = await world();
  return loadAll(w, longScreens(w), TABLETS, take);
});

/** Scrolls each field into view from above and from below and says what hides it. */
function hidden(page: Page, scope: string, size: Size): Promise<{ checked: number; bad: string[] }> {
  return page.evaluate(
    ({ scope, height }) => {
      const scroller = document.querySelector(".drawer.show") ?? document.scrollingElement!;
      const found = [...document.querySelectorAll<HTMLElement>(scope)].filter((e) => e.checkVisibility({ visibilityProperty: true }));
      const bad: string[] = [];
      for (const e of found) {
        const name = `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ""} "${(e.getAttribute("placeholder") ?? e.getAttribute("type") ?? e.textContent ?? "").slice(0, 24)}"`;
        for (const from of ["above", "below"]) {
          scroller.scrollTop = from === "above" ? scroller.scrollHeight : 0;
          e.scrollIntoView({ block: "nearest" });
          const r = e.getBoundingClientRect();
          const at = `${name} (${Math.round(r.width)}x${Math.round(r.height)}px, scrolled from ${from})`;
          if (r.top < -0.5 || r.bottom > height + 0.5) {
            bad.push(`${at} is not inside the viewport: ${Math.round(r.top)}..${Math.round(r.bottom)}px of ${height}px`);
            continue;
          }
          for (const [point, y] of [["top", r.top + 2], ["centre", r.top + r.height / 2]] as const) {
            const hit = document.elementFromPoint(r.left + r.width / 2, y);
            if (hit && e.contains(hit)) continue;
            const by = hit?.closest(".topbar, .drawer-head") ?? hit;
            bad.push(`${at}: its ${point} is covered by ${by ? `${by.tagName.toLowerCase()}.${by.getAttribute("class") ?? ""}` : "nothing"}`);
          }
        }
      }
      return { checked: found.length, bad };
    },
    { scope, height: size[1] },
  );
}

const PAGE_FIELDS = '.view input:not([type="hidden"]), .view select, .view textarea';
const DRAWER_FIELDS = '.drawer.show input:not([type="hidden"]), .drawer.show select, .drawer.show textarea, .drawer.show button.btn-block';

async function expectReachable(names: string[], scope: string) {
  const w = await world();
  const screens = clinicScreens(w).filter((s) => names.includes(s.name));
  expect(screens.map((s) => s.name).sort()).toEqual([...names].sort());
  const loads = values(await loadAll(w, screens, REDUCED, (page, size) => hidden(page, scope, size)));
  const empty = loads.filter((l) => l.value.checked === 0).map((l) => l.where);
  expect(empty, "screens with no field to check").toEqual([]);
  none("fields that cannot be seen and hit", findings(loads, (v) => v.bad));
}

/** The computed values the tablet block changes. */
async function computed(w: World, size: Size, device: Device) {
  const paid = w.paid.token;
  const at = <T>(url: string, ready: Screen["ready"], fn: (page: Page) => Promise<T>) =>
    withPage(w, size, paid, device, async (page) => {
      await open(w, page, { name: url, url, token: paid, ready });
      return fn(page);
    });
  const css = (page: Page, selector: string, ...props: string[]) =>
    page.locator(selector).first().evaluate((e, props) => props.map((p) => getComputedStyle(e).getPropertyValue(p)).join(" "), props);

  const [drawer, step1, step2] = await Promise.all([
    at("/patients", PATIENTS_DRAWER, async (p) => ({
      "search input font-size": await css(p, ".search input", "font-size"),
      "text input font-size": await css(p, '.drawer.show input[type="text"]', "font-size"),
      "number input font-size": await css(p, '.drawer.show input[type="number"]', "font-size"),
      "select font-size": await css(p, ".drawer.show select", "font-size"),
      "textarea font-size": await css(p, ".drawer.show textarea", "font-size"),
      ".btn min-height": await css(p, ".toolbar .btn", "min-height"),
      ".btn padding": await css(p, ".toolbar .btn", "padding"),
      ".menu-btn size": await css(p, ".menu-btn", "width", "height"),
      "drawer .x size": await css(p, ".drawer.show .x", "width", "height"),
      ".side overflow": await css(p, ".side", "overflow"),
      ".side-foot flex-wrap": await css(p, ".side-foot", "flex-wrap"),
      "html scroll-padding-top": await css(p, "html", "scroll-padding-top"),
    })),
    at("/session?id=tab_draft", STEP_1, async (p) => ({
      "STT select font-size": await css(p, ".voice .stt-pick select", "font-size"),
      ".mic size": await css(p, ".voice .mic", "width", "height"),
    })),
    at("/session?id=tab_draft", STEP_2, async (p) => ({
      ".chip-btn.num min-width": await css(p, ".chip-btn.num", "min-width"),
    })),
  ]);
  return { ...drawer, ...step1, ...step2 };
}

const TODAY = {
  "search input font-size": "14.5px",
  "text input font-size": "14.5px",
  "number input font-size": "14.5px",
  "select font-size": "14.5px",
  "textarea font-size": "14.5px",
  ".btn min-height": "auto",
  ".btn padding": "10px 17px",
  ".menu-btn size": "38px 38px",
  "drawer .x size": "32px 32px",
  ".side overflow": "visible",
  ".side-foot flex-wrap": "nowrap",
  "html scroll-padding-top": "auto",
  "STT select font-size": "12px",
  ".mic size": "42px 42px",
  ".chip-btn.num min-width": "34px",
};

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("tablet layout for every clinic screen (#277)", () => {
  it(
    "T1: on every screen and tablet viewport nothing scrolls sideways, sits outside the viewport or is truncated",
    async () => {
      none("layout faults", findings(values(await plain()), layoutFindings));
    },
    TIMEOUT,
  );

  it(
    "T2: the detectors report an injected 2000px div and an injected clipped span",
    async () => {
      const w = await world();
      const patients = clinicScreens(w).find((s) => s.name === "patients")!;
      await withPage(w, TABLETS[0], patients.token, "touch", async (page) => {
        await open(w, page, patients);
        const before = JSON.stringify(layoutFindings(await measure(page, TABLETS[0][0])));
        expect(before).not.toContain("tab-t2");
        await page.evaluate(() => {
          const view = document.querySelector(".view")!;
          const wide = document.createElement("div");
          wide.id = "tab-t2-wide";
          wide.style.cssText = "width:2000px;height:10px";
          const clip = document.createElement("span");
          clip.id = "tab-t2-clip";
          clip.style.cssText = "display:inline-block;width:20px;overflow:hidden;white-space:nowrap";
          clip.textContent = "نص طويل لا يتسع في عشرين بكسل";
          view.append(wide, clip);
        });
        const after = await measure(page, TABLETS[0][0]);
        expect(after.overflow.join("\n")).toContain("scrolls sideways");
        expect(after.outside.join("\n")).toContain("div#tab-t2-wide");
        expect(after.truncated.join("\n")).toContain("span#tab-t2-clip");
      });
    },
    TIMEOUT,
  );

  it(
    "T3: with 80-character and unbroken 60-character patient, therapist and staff names, emails and report text, nothing pushes or clips",
    async () => {
      none("layout faults with long values", findings(values(await long()), layoutFindings));
    },
    TIMEOUT,
  );

  it(
    "T4: every visible target on every screen, drawer, modal, open menu and banner is at least 44x44",
    async () => {
      const loads = values(await plain());
      expect(loads.filter((l) => l.value.targets === 0).map((l) => l.where), "screens with no target").toEqual([]);
      expect(loads.filter((l) => l.screen === "patient-file" && l.value.draftRows === 0).map((l) => l.where), "patient file without the draft row").toEqual([]);
      none("targets under 44x44", findings(loads, (m) => m.small));
    },
    TIMEOUT,
  );

  it(
    "T5: every input, select and textarea computes to at least 16px",
    async () => {
      const loads = values(await plain());
      const kinds = new Set(loads.flatMap((l) => l.value.fields.map((f) => f.kind)));
      expect([...kinds].sort(), "the video URL field and the STT select were measured").toEqual(["other", "stt-select", "video-url"]);
      none("fields under 16px", findings(loads, (m) => m.fields.filter((f) => f.size < 16).map((f) => `${f.element} has font-size ${f.size}px`)));
    },
    TIMEOUT,
  );

  it(
    "T6: at reduced height a field scrolled into view, from above and from below, is inside the viewport and not covered",
    async () => {
      await expectReachable(
        ["patients", "session-1", "session-2", "session-3-manual", "session-3-edit", "impact", "settings", "subscription-active", "subscription-checkout"],
        PAGE_FIELDS,
      );
    },
    TIMEOUT,
  );

  it(
    "T7: at reduced height every field and the submit button of the patient and staff drawers can be seen and hit",
    async () => {
      await expectReachable(["patients-drawer", "staff-drawer"], DRAWER_FIELDS);
    },
    TIMEOUT,
  );

  it(
    "T8: at 1133x400, and at 744x400 with the menu open, sign-out can be scrolled into view and hit",
    async () => {
      const w = await world();
      const wide: Screen = { name: "subscription-active", url: "/subscription", token: w.paid.token, ready: shows("[data-change-submit]") };
      const narrow: Screen = {
        name: "subscription-active, menu open",
        url: "/subscription",
        token: w.paid.token,
        ready: async (p) => {
          await shows("[data-change-submit]")(p);
          await openMenu(p);
        },
      };
      const signOut = (page: Page, size: Size) =>
        page.locator('.side a[href="/signout"]').evaluate((e, height) => {
          e.scrollIntoView({ block: "nearest" });
          const r = e.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          const inside = r.top >= -0.5 && r.bottom <= height + 0.5;
          return inside && !!hit && e.contains(hit)
            ? []
            : [`a[href="/signout"] (${Math.round(r.width)}x${Math.round(r.height)}px) cannot be hit: at ${Math.round(r.top)}..${Math.round(r.bottom)}px of ${height}px`];
        }, size[1]);
      const loads = values([
        ...(await loadAll(w, [wide], [[1133, 400]], signOut)),
        ...(await loadAll(w, [narrow], [[744, 400]], signOut)),
      ]);
      none("sign-out out of reach", findings(loads, (v) => v));
    },
    TIMEOUT,
  );

  it(
    "T9: clinic routes set interactive-widget=resizes-content beside width=device-width, and /signin does not",
    async () => {
      const w = await world();
      const names = new Set(clinicScreens(w).map((s) => s.name));
      const loads = values(await plain()).filter((l) => names.has(l.screen));
      expect(loads.length).toBeGreaterThan(0);
      const signin: Screen = { name: "signin", url: "/signin", token: null, ready: (p) => see(p, "input") };
      for (const l of values(await loadAll(w, [signin], [TABLETS[0]], take))) {
        expect(l.value.meta, `${l.where}: viewport meta`).toContain("width=device-width");
        expect(l.value.meta, `${l.where}: viewport meta`).not.toContain("interactive-widget");
      }
      none(
        "viewport meta on clinic routes",
        findings(loads, (m) =>
          ["width=device-width", "interactive-widget=resizes-content"]
            .filter((part) => !m.meta.includes(part))
            .map((part) => `meta viewport "${m.meta}" lacks ${part}`),
        ),
      );
    },
    TIMEOUT,
  );

  it(
    "T10: with a mouse at 1280x800 and 768x1024 the computed values are today's",
    async () => {
      const w = await world();
      for (const size of [[1280, 800], [768, 1024]] as const) {
        expect(await computed(w, size, "mouse"), `mouse at ${size[0]}x${size[1]}`).toEqual(TODAY);
      }
    },
    TIMEOUT,
  );

  it(
    "T11: with touch at 390x844 the computed values are today's",
    async () => {
      const w = await world();
      expect(await computed(w, [390, 844], "touch"), "touch at 390x844").toEqual(TODAY);
    },
    TIMEOUT,
  );
});
