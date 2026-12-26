import { rmSync } from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, signIn, startServer, type Server, type TestDb } from "./pg/harness.mjs";

// T1–T12 of #278 (phone layout for the remaining clinic screens), in a real
// browser against `next start` on a fresh database, written before the
// implementation, in a separate session, from the approved spec. PR 278-0 ships
// it with no app code, so T1, T3, T4, T6–T9 and T11 are red on main by design,
// until 278a merges. T2 (the detectors), T5 (the tables that scroll), T10
// (desktop and tablet) and T12 (the session page) are controls and green.
//
// The seeding, the screen list, `loadAll` and `measure` are copied from
// `pg-tablet-client.test.ts` (#277), without the session screens and the handout
// step. One database, one server and one browser for the file. `hasTouch` with
// `isMobile` is what makes the viewport meta count; `innerWidth` then grows on
// overflow, so every check compares against the configured width.
//
// The menu slides in .2s. T1 and T3 load with reduced motion; T6–T9 keep the
// motion and poll until the menu has arrived or gone. The only fixed wait is the
// one in T9 that gives a gesture time to move a page that must not move.
//
// Every id this file inserts starts `ph_`.
//
// The browser: playwright's bundled Chromium, else the installed Google Chrome,
// else the tests fail with both errors. They are never skipped.

const TIMEOUT = SERVER_START_MS + 180_000;
const PARALLEL = 6;
const PAGE_TIMEOUT = 8_000;
/** Longer than the menu's .2s slide by a wide margin. */
const MENU_TIMEOUT = 3_000;
const SCROLL_SETTLE = 600;

type Size = readonly [number, number];
const PHONES: readonly Size[] = [[360, 740], [375, 667], [390, 844]];
/** Phones too short for the whole menu. */
const SHORT: readonly Size[] = [[375, 500], [360, 560], [667, 375]];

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
        "could not launch a browser for the #278 test.\n" +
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
  const paid = await payClinic("ph_paid", "عيادة النخبة للعلاج الطبيعي والتأهيل");
  await account(server, db, "ph_paid", "therapist", "سارة القحطاني");
  const off = await account(server, db, "ph_paid", "therapist", "نورة العتيبي");
  await api(server, `/api/staff/${off.staffId}/deactivate`, { cookie: paid.cookie });
  await addPatient(db, "ph_paid", "ph_p1", "محمد بن عبدالله الدوسري");
  await addPatient(db, "ph_paid", "ph_p2", "فاطمة الزهراني");
  await addSession(db, "ph_paid", "ph_draft", "ph_p1", { therapist: "سارة القحطاني", report: REPORT });
  await addSession(db, "ph_paid", "ph_final", "ph_p1", { final: true, therapist: "سارة القحطاني", report: REPORT });
  await addSession(db, "ph_paid", "ph_final2", "ph_p2", { final: true, therapist: "سارة القحطاني", report: REPORT });

  // A new clinic is on trial: empty dashboard, checkout form, trial banner.
  await addClinic(db, "ph_trial", "عيادة جديدة");
  const trial = await account(server, db, "ph_trial", "owner", "خالد المطيري");

  // Past due: paid, the period ended 2 days ago, the renewal declined once.
  const due = await payClinic("ph_due", "عيادة متأخرة");
  const midnight = `(((now() AT TIME ZONE 'Asia/Riyadh')::date::timestamp AT TIME ZONE 'Asia/Riyadh') - interval '2 days')`;
  await founder(db, "ph_due", `current_period_start = (${midnight} - interval '1 month'), current_period_end = ${midnight}`);
  await api(server, "/api/payments/simulate", { cookie: due.cookie, body: { action: "charge_outcomes", outcomes: ["decline"] } });
  await api(server, "/api/payments/renewals", { headers: { authorization: `Bearer ${SECRET}` } });
  await api(server, "/api/payments/simulate", { cookie: due.cookie, body: { action: "webhooks" } });
  const status = (await db.query(`SELECT status FROM subscriptions WHERE clinic_id = 'ph_due'`))[0].status;
  if (status !== "past_due") throw new Error(`ph_due is ${status}, not past_due`);

  await addClinic(db, "ph_ro", "عيادة للقراءة فقط");
  const readOnly = await account(server, db, "ph_ro", "owner", "ريم الحربي");
  await founder(db, "ph_ro", `status = 'read_only'`);

  // Long names, emails and report text.
  await addClinic(db, "ph_long", "عيادة الأسماء الطويلة");
  await founder(db, "ph_long", `status = 'comped', seats = 10, current_period_end = NULL`);
  const longSpaced = await account(server, db, "ph_long", "owner", STAFF_SPACED, LONG_EMAIL(1));
  const longUnbroken = await account(server, db, "ph_long", "owner", STAFF_UNBROKEN, LONG_EMAIL(2));
  const therapists: [string, boolean][] = [[STAFF_SPACED, true], [STAFF_UNBROKEN, true], [STAFF_SPACED, false], [STAFF_UNBROKEN, false]];
  for (const [i, [name, active]] of therapists.entries()) {
    const t = await account(server, db, "ph_long", "therapist", name, LONG_EMAIL(3 + i));
    if (!active) await api(server, `/api/staff/${t.staffId}/deactivate`, { cookie: longSpaced.cookie });
  }
  for (const [kind, patient, therapist] of [["spaced", PATIENT_SPACED, STAFF_SPACED], ["unbroken", PATIENT_UNBROKEN, STAFF_UNBROKEN]]) {
    await addPatient(db, "ph_long", `ph_p_${kind}`, patient);
    await addSession(db, "ph_long", `ph_draft_${kind}`, `ph_p_${kind}`, { therapist, report: LONG_REPORT });
    await addSession(db, "ph_long", `ph_final_${kind}`, `ph_p_${kind}`, { final: true, therapist, report: LONG_REPORT });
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
const openMenu = async (page: Page) => {
  await hydrated(page);
  // Dispatched, not aimed: on main, with long names, the button is off-screen at 360.
  await page.locator(".menu-btn").dispatchEvent("click");
  await see(page, ".side.show");
};

const PATIENTS_DRAWER = clicks(".tbl-row.clickable", ".toolbar .btn-primary", ".drawer.show textarea");
const STAFF_DRAWER = clicks(".tbl-row .nm", ".toolbar .btn-primary", ".drawer.show #staff-name");

/** The clinic routes' screens, under the (clinic) layout, without the session page. */
function clinicScreens(w: World): Screen[] {
  const paid = w.paid.token;
  const s = (name: string, url: string, ready: Screen["ready"], token = paid): Screen => ({ name, url, ready, token });
  return [
    s("dashboard-empty", "/dashboard", shows("[data-first-run]", "[data-trial-owner] a"), w.trial.token),
    s("dashboard", "/dashboard", shows(".info-row a")),
    s("patients", "/patients", shows(".tbl-row.clickable")),
    s("patients-drawer", "/patients", PATIENTS_DRAWER),
    s("patient-file", "/patients/ph_p1", shows('.info-row[style*="cursor"]', 'a[href="/report/ph_final"]')),
    s("audit", "/patients/ph_p1/audit", shows(".tbl-row:not(.head)")),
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
    s("menu-open", "/dashboard", openMenu),
  ];
}

function reportScreens(w: World): Screen[] {
  return [
    { name: "report-approved", url: "/report/ph_final", token: w.paid.token, ready: (p) => see(p, ".rp-body") },
    { name: "report-unapproved", url: "/report/ph_draft", token: w.paid.token, ready: (p) => see(p, ".rp-wrap a.btn") },
  ];
}

function longScreens(w: World): Screen[] {
  const spaced = w.longSpaced.token;
  const unbroken = w.longUnbroken.token;
  const s = (name: string, url: string, ready: Screen["ready"], token = unbroken): Screen => ({ name, url, ready, token });
  const perKind = (["spaced", "unbroken"] as const).flatMap((kind) => {
    const token = kind === "spaced" ? spaced : unbroken;
    return [
      s(`long-${kind}-dashboard`, "/dashboard", shows(".info-row a"), token),
      s(`long-${kind}-patient-file`, `/patients/ph_p_${kind}`, shows('.info-row[style*="cursor"]'), token),
      s(`long-${kind}-audit`, `/patients/ph_p_${kind}/audit`, shows(".tbl-row:not(.head)"), token),
      s(`long-${kind}-report`, `/report/ph_final_${kind}`, (p) => see(p, ".rp-body"), token),
      s(`long-${kind}-menu-open`, "/dashboard", openMenu, token),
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
type Motion = "reduce" | "no-preference";

/**
 * One context per viewport, account, device and motion, so its pages share the
 * HTTP cache. Closing the browser closes them.
 */
const contexts = new Map<string, Promise<BrowserContext>>();

async function makeContext(w: World, size: Size, token: string | null, device: Device, motion: Motion): Promise<BrowserContext> {
  const ctx = await w.browser.newContext({
    viewport: { width: size[0], height: size[1] },
    hasTouch: device === "touch",
    isMobile: device === "touch",
    reducedMotion: motion,
  });
  if (token) await ctx.addCookies([{ name: "mada_session", value: token, url: w.server.base }]);
  return ctx;
}

/** A new page for one load, closed afterwards. */
async function withPage<T>(w: World, size: Size, token: string | null, device: Device, fn: (page: Page) => Promise<T>, motion: Motion = "reduce"): Promise<T> {
  const key = `${size.join("x")} ${device} ${motion} ${token}`;
  let ctx = contexts.get(key);
  if (!ctx) contexts.set(key, (ctx = makeContext(w, size, token, device, motion)));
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
async function loadAll<T>(w: World, screens: Screen[], sizes: readonly Size[], take: (page: Page, size: Size) => Promise<T>): Promise<Loaded<T>[]> {
  const jobs = screens.flatMap((screen) => sizes.map((size) => ({ screen, size })));
  const out: Loaded<T>[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (next < jobs.length) {
        const { screen, size } = jobs[next++];
        const where = `${screen.name} @ ${size[0]}x${size[1]}`;
        try {
          const value = await withPage(w, size, screen.token, "touch", async (page) => {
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
};

function measure(page: Page, width: number): Promise<Measure> {
  return page.evaluate((width) => {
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
    /** The only elements allowed to scroll sideways: the staff table and the audit table. */
    const tableRoute = location.pathname === "/staff" || location.pathname.endsWith("/audit");
    const allowed = (e: Element) => tableRoute && e.matches(".tbl") && scrolls(e);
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
    return { overflow, outside, truncated, sideways };
  }, width);
}
const layoutFindings = (m: Measure) => [...m.overflow, ...m.outside, ...m.truncated, ...m.sideways];
const findings = <T>(loads: { where: string; value: T }[], pick: (v: T) => string[]) =>
  loads.flatMap((l) => pick(l.value).map((what) => ({ where: l.where, what })));

const take = (page: Page, size: Size) => measure(page, size[0]);
const plain = once(async () => {
  const w = await world();
  return loadAll(w, [...clinicScreens(w), ...reportScreens(w)], PHONES, take);
});
const long = once(async () => {
  const w = await world();
  return loadAll(w, longScreens(w), PHONES, take);
});

/* ─── Menu ─────────────────────────────────────────────────────────────── */

/** Polls in the page until the menu has finished opening; false when it has not by `MENU_TIMEOUT`. */
function menuOpens(page: Page, width: number): Promise<boolean> {
  return page
    .waitForFunction(
      (width) => {
        const side = document.querySelector(".side")!;
        const r = side.getBoundingClientRect();
        return side.classList.contains("show") && getComputedStyle(side).visibility === "visible" && r.left >= -0.5 && r.right <= width + 0.5;
      },
      width,
      { timeout: MENU_TIMEOUT },
    )
    .then(() => true, () => false);
}

/** Polls in the page until the menu and its backdrop are gone; false when they are not by `MENU_TIMEOUT`. */
function menuCloses(page: Page): Promise<boolean> {
  return page
    .waitForFunction(() => !document.querySelector(".side")!.classList.contains("show") && !document.querySelector(".scrim"), undefined, { timeout: MENU_TIMEOUT })
    .then(() => true, () => false);
}

/** Polls until the closed menu computes to hidden, which it does at the end of the slide. */
function menuHides(page: Page): Promise<boolean> {
  return page
    .waitForFunction(() => getComputedStyle(document.querySelector(".side")!).visibility === "hidden", undefined, { timeout: MENU_TIMEOUT })
    .then(() => true, () => false);
}

const menuState = (page: Page) =>
  page.locator(".side").evaluate((e) => {
    const r = e.getBoundingClientRect();
    return `.side class "${e.className}", visibility ${getComputedStyle(e).visibility}, at ${Math.round(r.left)}..${Math.round(r.right)}px`;
  });

/** A point on the backdrop: the menu is on the right, so the left edge is clear of it. */
const BACKDROP_X = 40;

/** Resolves at the next animation frame of the page. */
const frame = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));

/** `scrollY` once it has stayed the same for 10 frames, so that any fling has ended. */
const atRest = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((done) => {
        let last = window.scrollY;
        let still = 0;
        const tick = () => {
          still = window.scrollY === last ? still + 1 : 0;
          last = window.scrollY;
          if (still < 10) requestAnimationFrame(tick);
          else done(last);
        };
        requestAnimationFrame(tick);
      }),
  );

/* ─── Tables ───────────────────────────────────────────────────────────── */

const STACKED = [
  { name: "patients", url: "/patients", cells: 5 },
  { name: "followup", url: "/followup", cells: 4 },
] as const;

/** The header must be gone and every cell of every row whole, apart, and the name across the row. */
function stacked(page: Page, cells: number): Promise<string[]> {
  return page.evaluate((cells) => {
    const bad: string[] = [];
    const table = document.querySelector(".tbl")!.getBoundingClientRect();
    const head = document.querySelector(".tbl-row.head");
    if (!head) bad.push("div.tbl-row.head is missing");
    else if (getComputedStyle(head).display !== "none") bad.push(`div.tbl-row.head is displayed: ${getComputedStyle(head).display}`);
    const rows = [...document.querySelectorAll(".tbl-row:not(.head)")];
    if (!rows.length) bad.push("div.tbl has no data row");
    rows.forEach((row, i) => {
      const at = `row ${i + 1}`;
      const found = [...row.children];
      if (found.length !== cells) bad.push(`${at} has ${found.length} cells, not ${cells}`);
      const boxes = found.map((cell, n) => ({
        cell,
        r: cell.getBoundingClientRect(),
        name: `${at} cell ${n + 1} "${(cell.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24)}"`,
      }));
      for (const { cell, r, name } of boxes) {
        if (!(r.width > 0 && r.height > 0 && cell.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) {
          bad.push(`${name} is not visible: ${Math.round(r.width)}x${Math.round(r.height)}px`);
        }
        if (r.left < table.left - 0.5 || r.right > table.right + 0.5 || r.top < table.top - 0.5 || r.bottom > table.bottom + 0.5) {
          bad.push(`${name} is outside the table: ${Math.round(r.left)}..${Math.round(r.right)}px, table ${Math.round(table.left)}..${Math.round(table.right)}px`);
        }
      }
      for (let a = 0; a < boxes.length; a++) {
        for (let b = a + 1; b < boxes.length; b++) {
          const x = Math.min(boxes[a].r.right, boxes[b].r.right) - Math.max(boxes[a].r.left, boxes[b].r.left);
          const y = Math.min(boxes[a].r.bottom, boxes[b].r.bottom) - Math.max(boxes[a].r.top, boxes[b].r.top);
          if (x > 0.5 && y > 0.5) bad.push(`${boxes[a].name} overlaps ${boxes[b].name} by ${Math.round(x)}x${Math.round(y)}px`);
        }
      }
      const width = row.getBoundingClientRect().width;
      if (boxes.length && boxes[0].r.width < 0.8 * width) {
        bad.push(`${boxes[0].name} is ${Math.round(boxes[0].r.width)}px wide, under 80% of its ${Math.round(width)}px row`);
      }
    });
    return bad;
  }, cells);
}

/** The table scrolls in its box, the page does not, and each `targets` element can be brought in and hit. */
function scrollsInBox(page: Page, targets: string, width: number): Promise<{ checked: number; bad: string[] }> {
  return page.evaluate(
    ({ targets, width }) => {
      const bad: string[] = [];
      const table = document.querySelector(".tbl")!;
      const overflowX = getComputedStyle(table).overflowX;
      if (!["auto", "scroll"].includes(overflowX) || table.scrollWidth <= table.clientWidth + 1) {
        bad.push(`div.tbl does not scroll sideways: overflow-x ${overflowX}, content ${table.scrollWidth}px in ${table.clientWidth}px`);
      }
      const root = document.documentElement;
      if (root.scrollWidth > width) bad.push(`the document scrolls sideways: scrollWidth ${root.scrollWidth}px at width ${width}px`);
      const found = [...document.querySelectorAll(targets)];
      for (const e of found) {
        const name = `${e.tagName.toLowerCase()} "${(e.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24)}"`;
        e.scrollIntoView({ block: "center", inline: "nearest" });
        const r = e.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (r.left < -0.5 || r.right > width + 0.5 || !hit || !e.contains(hit)) {
          bad.push(`${name} cannot be scrolled into view and hit: at ${Math.round(r.left)}..${Math.round(r.right)}px of ${width}px`);
        }
        if (window.scrollX !== 0) bad.push(`${name}: bringing it into view scrolled the page sideways by ${window.scrollX}px`);
      }
      return { checked: found.length, bad };
    },
    { targets, width },
  );
}

/* ─── Desktop and tablet ───────────────────────────────────────────────── */

/** The computed values the phone block changes. The menu is opened, where there is a button, for `html`. */
async function computed(w: World, size: Size, device: Device) {
  const paid = w.paid.token;
  const out: Record<string, string> = {};
  for (const table of STACKED) {
    await withPage(w, size, paid, device, async (page) => {
      await open(w, page, { name: table.name, url: table.url, token: paid, ready: shows(".tbl-row.clickable") });
      const css = (selector: string, prop: string) => page.locator(selector).first().evaluate((e, prop) => getComputedStyle(e).getPropertyValue(prop), prop);
      out[`${table.name} row display`] = await css(".tbl-row:not(.head)", "display");
      out[`${table.name} header display`] = await css(".tbl-row.head", "display");
      out[`${table.name} row columns`] = String((await css(".tbl-row:not(.head)", "grid-template-columns")).split(" ").length);
      out[".side visibility"] = await css(".side", "visibility");
      out[".nav overflow"] = await css(".nav", "overflow");
      out[".side-foot display"] = await css(".side-foot", "display");
      out[".view overflow-wrap"] = await css(".view", "overflow-wrap");
      if (await page.locator(".menu-btn").isVisible()) {
        await page.locator(".menu-btn").click();
        await see(page, ".side.show");
      }
      out[`${table.name} html overflow`] = await css("html", "overflow");
    });
  }
  return out;
}

const TODAY_MOUSE = {
  "patients row display": "grid",
  "patients header display": "grid",
  "patients row columns": "5",
  "followup row display": "grid",
  "followup header display": "grid",
  "followup row columns": "4",
  ".side visibility": "visible",
  ".nav overflow": "visible",
  ".side-foot display": "flex",
  ".view overflow-wrap": "normal",
  "patients html overflow": "visible",
  "followup html overflow": "visible",
};
/** Touch tablets already wrap long values (#277). */
const TODAY_TOUCH = { ...TODAY_MOUSE, ".view overflow-wrap": "anywhere" };

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("phone layout for the remaining clinic screens (#278)", () => {
  it(
    "T1: on every screen but the session and every phone viewport nothing scrolls sideways, sits outside the viewport or is truncated",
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
      await withPage(w, PHONES[0], patients.token, "touch", async (page) => {
        await open(w, page, patients);
        const before = JSON.stringify(layoutFindings(await measure(page, PHONES[0][0])));
        expect(before).not.toContain("ph-t2");
        await page.evaluate(() => {
          const view = document.querySelector(".view")!;
          const wide = document.createElement("div");
          wide.id = "ph-t2-wide";
          wide.style.cssText = "width:2000px;height:10px";
          const clip = document.createElement("span");
          clip.id = "ph-t2-clip";
          clip.style.cssText = "display:inline-block;width:20px;overflow:hidden;white-space:nowrap";
          clip.textContent = "نص طويل لا يتسع في عشرين بكسل";
          view.append(wide, clip);
        });
        const after = await measure(page, PHONES[0][0]);
        expect(after.overflow.join("\n")).toContain("scrolls sideways");
        expect(after.outside.join("\n")).toContain("div#ph-t2-wide");
        expect(after.truncated.join("\n")).toContain("span#ph-t2-clip");
      });
    },
    TIMEOUT,
  );

  it(
    "T3: with 80-character and unbroken 60-character patient, therapist and staff names, long emails and report text, nothing pushes or clips",
    async () => {
      none("layout faults with long values", findings(values(await long()), layoutFindings));
    },
    TIMEOUT,
  );

  it(
    "T4: patients and follow-up rows are stacked: no header, every cell whole and apart, the name across the row",
    async () => {
      const w = await world();
      const found: { where: string; what: string }[] = [];
      for (const size of PHONES) {
        for (const table of STACKED) {
          const where = `${table.name} @ ${size[0]}x${size[1]}`;
          await withPage(w, size, w.paid.token, "touch", async (page) => {
            await open(w, page, { name: table.name, url: table.url, token: w.paid.token, ready: shows(".tbl-row.clickable") });
            for (const what of await stacked(page, table.cells)) found.push({ where, what });
            if (table.name !== "patients") return;
            await page.locator(".search input").fill("لا-يوجد-مريض-بهذا-الاسم");
            await see(page, ".tbl .empty");
            expect(await page.locator(".tbl-row:not(.head)").count(), `${where}: rows after a search with no match`).toBe(0);
            const empty = await page.locator(".tbl .empty").evaluate((e) => {
              const r = e.getBoundingClientRect();
              const t = e.closest(".tbl")!.getBoundingClientRect();
              const whole = r.width > 0 && r.left >= t.left - 0.5 && r.right <= t.right + 0.5 && e.scrollWidth <= e.clientWidth + 1;
              return whole ? [] : [`div.empty is cut: ${Math.round(r.left)}..${Math.round(r.right)}px in a table at ${Math.round(t.left)}..${Math.round(t.right)}px`];
            });
            const head = await page.locator(".tbl-row.head").evaluate((e) => (getComputedStyle(e).display === "none" ? [] : ["div.tbl-row.head is displayed"]));
            for (const what of [...empty, ...head, ...layoutFindings(await measure(page, size[0]))]) found.push({ where: `${where}, no match`, what });
          });
        }
      }
      none("rows that are not stacked", found);
    },
    TIMEOUT,
  );

  it(
    "T5: the staff and audit tables scroll in their own box, the page does not, and the last cell can be brought in and hit",
    async () => {
      const w = await world();
      const tables = [
        { name: "staff", url: "/staff", ready: shows(".tbl-row .btn-danger"), targets: ".tbl-row:not(.head) button" },
        { name: "audit", url: "/patients/ph_p1/audit", ready: shows(".tbl-row:not(.head)"), targets: ".tbl-row:not(.head) > :last-child" },
      ];
      const found: { where: string; what: string }[] = [];
      for (const size of PHONES) {
        for (const table of tables) {
          const where = `${table.name} @ ${size[0]}x${size[1]}`;
          await withPage(w, size, w.paid.token, "touch", async (page) => {
            await open(w, page, { ...table, token: w.paid.token });
            const result = await scrollsInBox(page, table.targets, size[0]);
            expect(result.checked, `${where}: ${table.targets} to check`).toBeGreaterThan(0);
            for (const what of result.bad) found.push({ where, what });
          });
        }
      }
      none("tables out of reach", found);
    },
    TIMEOUT,
  );

  it(
    "T6: the closed menu is hidden, Tab never lands inside it, and it causes no sideways scroll",
    async () => {
      const w = await world();
      const found: { where: string; what: string }[] = [];
      for (const size of PHONES) {
        const where = `dashboard @ ${size[0]}x${size[1]}`;
        await withPage(
          w,
          size,
          w.paid.token,
          "touch",
          async (page) => {
            await open(w, page, { name: "dashboard", url: "/dashboard", token: w.paid.token, ready: shows(".info-row a") });
            if (!(await menuHides(page))) found.push({ where, what: `the closed menu is not hidden: ${await menuState(page)}` });
            const inside: string[] = [];
            let menuButton = false;
            let cycled = false;
            for (let i = 0; i < 200 && !cycled; i++) {
              await page.keyboard.press("Tab");
              const stop = await page.evaluate(() => {
                const e = document.activeElement;
                if (!e || e === document.body) return null;
                const seen = e.hasAttribute("data-ph-tabbed");
                e.setAttribute("data-ph-tabbed", "");
                return {
                  seen,
                  menuButton: e.matches(".menu-btn"),
                  inside: e.closest(".side") ? `${e.tagName.toLowerCase()} "${(e.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 24)}"` : null,
                };
              });
              if (!stop) continue;
              cycled = stop.seen;
              menuButton ||= stop.menuButton;
              if (!stop.seen && stop.inside) inside.push(stop.inside);
            }
            expect(cycled, `${where}: focus came back to an element already visited`).toBe(true);
            expect(menuButton, `${where}: Tab reached button.menu-btn`).toBe(true);
            for (const e of inside) found.push({ where, what: `Tab lands inside the closed menu, on ${e}` });
            const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
            if (scrollWidth > size[0]) found.push({ where, what: `the document scrolls sideways with .side closed: scrollWidth ${scrollWidth}px` });
          },
          "no-preference",
        );
      }
      none("the closed menu is reachable", found);
    },
    TIMEOUT,
  );

  it(
    "T7: the button opens the menu; a backdrop tap or a nav item, the current page's included, closes and hides it",
    async () => {
      const w = await world();
      const found: { where: string; what: string }[] = [];
      for (const size of PHONES) {
        const where = `dashboard @ ${size[0]}x${size[1]}`;
        await withPage(
          w,
          size,
          w.paid.token,
          "touch",
          async (page) => {
            await open(w, page, { name: "dashboard", url: "/dashboard", token: w.paid.token, ready: shows(".info-row a") });
            const closes: [string, () => Promise<unknown>][] = [
              ["a backdrop tap", () => page.touchscreen.tap(BACKDROP_X, size[1] / 2)],
              ["a tap on the current page's nav item", () => page.locator('.side .nav-item[href="/dashboard"]').tap()],
              ["a tap on the patients nav item", () => page.locator('.side .nav-item[href="/patients"]').tap()],
            ];
            for (const [how, close] of closes) {
              await page.locator(".menu-btn").tap();
              expect(await menuOpens(page, size[0]), `${where}: button.menu-btn opens the menu, visible, before ${how}: ${await menuState(page)}`).toBe(true);
              await close();
              expect(await menuCloses(page), `${where}: ${how} closes the menu: ${await menuState(page)}`).toBe(true);
              if (!(await menuHides(page))) found.push({ where, what: `after ${how} the menu is not hidden: ${await menuState(page)}` });
            }
            await page.waitForURL("**/patients");
          },
          "no-preference",
        );
      }
      none("the closed menu stays visible", found);
    },
    TIMEOUT,
  );

  it(
    "T8: on short phones every nav link and sign-out in the open menu can be scrolled into view and hit",
    async () => {
      const w = await world();
      const accounts = [
        { account: "short names", login: w.paid },
        { account: "80-character names", login: w.longSpaced },
        { account: "unbroken 60-character names", login: w.longUnbroken },
      ];
      const found: { where: string; what: string }[] = [];
      for (const size of SHORT) {
        for (const { account, login } of accounts) {
          const where = `menu-open (${account}) @ ${size[0]}x${size[1]}`;
          await withPage(
            w,
            size,
            login.token,
            "touch",
            async (page) => {
              await open(w, page, { name: "menu-open", url: "/dashboard", token: login.token, ready: openMenu });
              expect(await menuOpens(page, size[0]), `${where}: the menu opens: ${await menuState(page)}`).toBe(true);
              expect(await page.locator(".side .nav-item").count(), `${where}: .side .nav-item`).toBe(8);
              const bad = await page.locator('.side .nav-item, .side a[href="/signout"]').evaluateAll(
                (all, { width, height }) =>
                  all.flatMap((e) => {
                    e.scrollIntoView({ block: "nearest" });
                    const r = e.getBoundingClientRect();
                    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                    const inside = r.top >= -0.5 && r.bottom <= height + 0.5 && r.left >= -0.5 && r.right <= width + 0.5;
                    return inside && hit && e.contains(hit)
                      ? []
                      : [`a[href="${e.getAttribute("href")}"] cannot be hit: at ${Math.round(r.top)}..${Math.round(r.bottom)}px of ${height}px`];
                  }),
                { width: size[0], height: size[1] },
              );
              for (const what of bad) found.push({ where, what });
              // `scrollIntoView` also scrolls an `overflow: hidden` box, which a finger cannot.
              const byHand = await page
                .locator(".side .nav")
                .evaluate((e) => e.scrollHeight <= e.clientHeight + 1 || ["auto", "scroll"].includes(getComputedStyle(e).overflowY));
              if (!byHand) found.push({ where, what: ".nav can be scrolled by hand" });
            },
            "no-preference",
          );
        }
      }
      none("menu entries out of reach", found);
    },
    TIMEOUT,
  );

  it(
    "T9: with the menu open a wheel and a touch gesture on the backdrop leave the page still, and after closing it scrolls",
    async () => {
      const w = await world();
      const size: Size = [375, 500];
      const where = "patient-file @ 375x500";
      await withPage(
        w,
        size,
        w.paid.token,
        "touch",
        async (page) => {
          await open(w, page, { name: "patient-file", url: "/patients/ph_p1", token: w.paid.token, ready: shows('.info-row[style*="cursor"]') });
          const cdp = await page.context().newCDPSession(page);
          /**
           * A finger dragged up the backdrop from y = 400 to 150, a move per frame.
           * `Input.synthesizeScrollGesture` moved nothing on the Linux CI runner.
           */
          const drag = async () => {
            const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) =>
              cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: BACKDROP_X, y }] });
            await touch("touchStart", 400);
            for (let y = 375; y >= 150; y -= 25) {
              await touch("touchMove", y);
              await frame(page);
            }
            await touch("touchEnd");
          };
          const gestures: [string, () => Promise<unknown>][] = [
            [
              "a wheel",
              async () => {
                await page.mouse.move(BACKDROP_X, 250);
                await page.mouse.wheel(0, 250);
              },
            ],
            ["a touch gesture", drag],
          ];
          /** Waits for any motion to end and puts the page back at the top. */
          const reset = async () => {
            await atRest(page);
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.waitForFunction(() => window.scrollY === 0);
          };
          /** The gesture must move the page from the top. */
          const moves = async (gesture: () => Promise<unknown>, message: string) => {
            await gesture();
            await expect.poll(() => page.evaluate(() => window.scrollY), { timeout: MENU_TIMEOUT, message }).toBeGreaterThan(0);
            await reset();
          };
          /** `scrollY` after a gesture that must not move the page has had time to. */
          const stays = async (gesture: () => Promise<unknown>) => {
            await gesture();
            await page.waitForTimeout(SCROLL_SETTLE);
            const y = await atRest(page);
            await reset();
            return y;
          };

          const room = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
          expect(room, `${where}: html has room to scroll`).toBeGreaterThan(0);
          for (const [name, gesture] of gestures) {
            await moves(gesture, `${where}: ${name} moves the page with the menu closed`);
          }

          await page.locator(".menu-btn").tap();
          expect(await menuOpens(page, size[0]), `${where}: the menu opens: ${await menuState(page)}`).toBe(true);
          // The wheel is at y = 250 and the drag starts at 400.
          for (const at of [250, 400]) {
            const under = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className ?? "", [BACKDROP_X, at]);
            expect(under, `${where}: the gestures start on div.scrim at y ${at}`).toContain("scrim");
          }
          const found: { where: string; what: string }[] = [];
          for (const [name, gesture] of gestures) {
            const y = await stays(gesture);
            if (y !== 0) found.push({ where, what: `${name} on div.scrim moved the page behind the menu to scrollY ${y}` });
          }

          await page.touchscreen.tap(BACKDROP_X, 250);
          expect(await menuCloses(page), `${where}: a backdrop tap closes the menu: ${await menuState(page)}`).toBe(true);
          for (const [name, gesture] of gestures) {
            await moves(gesture, `${where}: ${name} moves the page after the menu closes`);
          }
          none("the page behind the menu scrolls", found);
        },
        "no-preference",
      );
    },
    TIMEOUT,
  );

  it(
    "T10: with a mouse at 1280x800 and 768x1024 and with touch at 744x1133 and 1024x1366 the computed values are today's",
    async () => {
      const w = await world();
      const devices: [Device, Size, typeof TODAY_MOUSE][] = [
        ["mouse", [1280, 800], TODAY_MOUSE],
        ["mouse", [768, 1024], TODAY_MOUSE],
        ["touch", [744, 1133], TODAY_TOUCH],
        ["touch", [1024, 1366], TODAY_TOUCH],
      ];
      for (const [device, size, today] of devices) {
        expect(await computed(w, size, device), `${device} at ${size[0]}x${size[1]}`).toEqual(today);
      }
    },
    TIMEOUT,
  );

  it(
    "T11: with a mouse the patients row is a grid at 700x900 and flex at 699x900",
    async () => {
      const w = await world();
      const display = (size: Size) =>
        withPage(w, size, w.paid.token, "mouse", async (page) => {
          await open(w, page, { name: "patients", url: "/patients", token: w.paid.token, ready: shows(".tbl-row.clickable") });
          return page.locator(".tbl-row.clickable").first().evaluate((e) => getComputedStyle(e).display);
        });
      expect(await display([700, 900]), "patients @ 700x900: div.tbl-row.clickable display").toBe("grid");
      expect(await display([699, 900]), "patients @ 699x900: div.tbl-row.clickable display").toBe("flex");
    },
    TIMEOUT,
  );

  it(
    "T12: the session page's view still wraps as before at 375",
    async () => {
      const w = await world();
      await withPage(w, [375, 667], w.paid.token, "touch", async (page) => {
        await open(w, page, { name: "session", url: "/session?id=ph_draft", token: w.paid.token, ready: shows(".view .wiz-steps") });
        const wrap = await page.locator(".view").evaluate((e) => getComputedStyle(e).overflowWrap);
        expect(wrap, "session @ 375x667: div.view overflow-wrap").toBe("normal");
      });
    },
    TIMEOUT,
  );
});
