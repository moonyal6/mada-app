import { createHash, randomBytes } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// AV8 of #113 (the owner sees who accessed a patient's record), in a real
// browser against `next start` on a fresh database, written before the
// implementation, in a separate session, from the approved spec (v2). PR
// 113-0 ships it with no app code and no migration, so it is red on main by
// design, until 113a merges: on main step 1 finds no سجل الاطلاع والتعديل
// link on the patient screen. AV1–AV7 are in pg-audit-view.test.ts.
//
// The test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`). As admin it adds own1 (owner, c1) and th1
// (therapist, c1), a session for each through the real auth_session_create,
// a draft sB for p1 dated 2026-11-20, and nine history rows for p1, each by
// th1, each with an explicit `at` on 2026-11-20: one of each of the eight
// kinds before #113 (09:00 to 09:07, the session kinds on sB) and a second
// patient_opened at 09:04:30.
//
// own1's browser context runs in America/New_York, so a time shown in the
// browser's zone (04:04 for 09:04:30Z) and one shown in the clinic's,
// Asia/Riyadh (12:04), differ. th1 has a second context.
//
// `events(db)` is, as admin, SELECT clinic_id, staff_id, patient_id, kind,
// session_id FROM audit_events ORDER BY id. A row is written [clinic,
// account, patient, kind, session]. Rows are read after the network is idle,
// as in AE8: no request in flight for 700 ms, counted on the page's own
// request events.
//
// Text queries are scoped to their container: the link set of the patient
// screen's content, the view's `.tbl`, the view's `h3`, and the `Empty`
// card (`.view .empty`). سجل الاطلاع والتعديل is also a substring of the
// heading and of the audit_opened label.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome (`channel: "chrome"`), else the test fails with
// both errors and the fix. It is never skipped.

const TIMEOUT = SERVER_START_MS + 180_000;

/** The fixed "createdAt" of the rows the test adds. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

/** The seed's p1. */
const P1_NAME = "محمد عبدالله العتيبي";

/** The owner's link on the patient screen (SCOPE 9). */
const AUDIT_LINK = "سجل الاطلاع والتعديل";
/** The view's heading for p1 (SCOPE 6). */
const HEADING = `سجل الاطلاع والتعديل على ملف ${P1_NAME}`;
/** The note under the heading, always shown (D12). */
const NOTE =
  "يبدأ هذا السجل من تاريخ تفعيله في العيادة ولا يشمل ما قبله. ولا يشمل عرض القوائم أو المواعيد أو الفواتير أو نشرة المريض، ولا تعديل التقييم أو الخطة أو التمارين، ولا موافقة المريض على التسجيل، ولا ما يعود من بيانات بعد الحفظ.";
/** The back link (SCOPE 6). */
const BACK = "→ رجوع لملف المريض";
/** The table's column heads, in order (SCOPE 6). */
const HEADS = ["الوقت", "الحساب", "الإجراء", "الجلسة"];
const ACTION = "الإجراء";

/** Each kind's label (SCOPE 6). */
const KIND_LABEL: Record<string, string> = {
  patient_opened: "عرض بيانات المريض",
  session_opened: "فتح الجلسة",
  patient_created: "إنشاء ملف المريض",
  diagnosis_changed: "تعديل التشخيص المعتمد",
  report_changed: "تعديل التقرير",
  report_sealed: "اعتماد التقرير",
  report_unsealed: "إلغاء اعتماد التقرير",
  session_finished: "إنهاء الجلسة",
  audit_opened: "عرض سجل الاطلاع والتعديل",
};

/** What a refused open says (#111 D13), and the link under it. */
const OPEN_REFUSED = "تعذّر فتح بيانات المريض الآن. حاول مرة أخرى بعد قليل.";
const OPEN_RECORDS = "فتح سجل المرضى";
/** The card for any other failure (SCOPE 6). */
const PATIENT_MISSING = "المريض غير موجود.";
/** The card for a 403 (SCOPE 6). */
const OWNER_ONLY = "هذه الصفحة لمالك العيادة فقط.";

/** AE5's first break: no row can be inserted. */
const BREAK = `ALTER TABLE audit_events ADD CONSTRAINT av_refuse CHECK (false) NOT VALID`;
const REPAIR = `ALTER TABLE audit_events DROP CONSTRAINT av_refuse`;

const VIEW = ".view";
const CARD = ".view .empty";
const TABLE = ".view .tbl";

/** Launches Chromium: the bundled one, else Google Chrome. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #113 test.\n" +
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

/** Every audit row, as admin, in id order. */
async function events(db: TestDb): Promise<EventRow[]> {
  return (await db.query(`SELECT clinic_id, staff_id, patient_id, kind, session_id FROM audit_events ORDER BY id`)).map(
    (r): EventRow => [r.clinic_id, r.staff_id, r.patient_id, r.kind, r.session_id],
  );
}

/** The rows added since the last call: `fresh()` gives them and moves the mark. */
function rowWatch(db: TestDb) {
  let seen = 0;
  return async function fresh(): Promise<EventRow[]> {
    const all = await events(db);
    const out = all.slice(seen);
    seen = all.length;
    return out;
  };
}

/* ─── Setup ────────────────────────────────────────────────────────────── */

/** sha256 of the cookie token, as #46 D3 defines it (the harness's rule). */
const tokenHash = (token: string) => createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");

/** Adds an account and its membership as admin, and a session through the real auth_session_create. Returns the token. */
async function account(db: TestDb, id: string, name: string, role: "owner" | "therapist"): Promise<string> {
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, NULL, $3, $4)`, [id, name, `${id}@av8.test`, CREATED_AT]);
  await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, 'c1', $2, $3)`, [id, role, CREATED_AT]);
  const token = randomBytes(32).toString("base64url");
  await db.query(`SELECT auth_session_create($1, $2)`, [tokenHash(token), id]);
  return token;
}

/** p1's history, by th1, each with its `at`, in insertion order. */
const HISTORY: [kind: string, withSession: boolean, at: string][] = [
  ["patient_created", false, "2026-11-20T09:00:00.000Z"],
  ["patient_opened", false, "2026-11-20T09:01:00.000Z"],
  ["session_opened", true, "2026-11-20T09:02:00.000Z"],
  ["diagnosis_changed", true, "2026-11-20T09:03:00.000Z"],
  ["report_changed", true, "2026-11-20T09:04:00.000Z"],
  ["report_sealed", true, "2026-11-20T09:05:00.000Z"],
  ["report_unsealed", true, "2026-11-20T09:06:00.000Z"],
  ["session_finished", true, "2026-11-20T09:07:00.000Z"],
  ["patient_opened", false, "2026-11-20T09:04:30.000Z"],
];

/**
 * Counts a page's requests in flight. `idle()` resolves once none has been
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

/** A signed-in page in its own context, and the wait for its network to settle after a load. */
async function signedInPage(browser: Browser, server: Server, token: string, options: { timezoneId?: string } = {}) {
  const context: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  await context.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  const page = await context.newPage();
  const idle = trackNetwork(page);
  const settled = async () => {
    await page.waitForLoadState("networkidle");
    await idle();
  };
  return { page, settled };
}

/**
 * The setup: migrated through the server; own1 and th1 added and signed in
 * as admin; the draft sB for p1; p1's history. The browser is closed in a
 * deferred cleanup.
 */
async function setup(ctx: Ctx) {
  const { db, server } = ctx;
  await migrate(server.base);
  const own1 = await account(db, "own1", "مالكة العيادة", "owner");
  const th1 = await account(db, "th1", "د. ليلى الحربي", "therapist");
  await db.query(
    `INSERT INTO sessions(id, "patientId", status, dialogue, report, date, "handoutToken", "createdAt", "updatedAt", "finishedAt", clinic_id, staff_id)
     VALUES ('sB', 'p1', 'draft', '', '', '2026-11-20', 'tok_av8_b', $1, $1, NULL, 'c1', 'th1')`,
    [CREATED_AT],
  );
  for (const [kind, withSession, at] of HISTORY) {
    await db.query(
      `INSERT INTO audit_events(clinic_id, staff_id, patient_id, kind, session_id, at) VALUES ('c1', 'th1', 'p1', $1, $2, $3::timestamptz)`,
      [kind, withSession ? "sB" : null, at],
    );
  }
  const browser = await launchBrowser();
  ctx.defer(() => browser.close());
  return { browser, own1, th1 };
}

/* ─── Reading the page ─────────────────────────────────────────────────── */

/** A locator's text once it shows, waiting up to 15 s; null when it never does. */
async function textOnceVisible(page: Page, selector: string): Promise<string | null> {
  const el = page.locator(selector);
  await el.first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
  return (await el.count()) > 0 ? ((await el.first().textContent()) ?? "").trim() : null;
}

/** The content area's links whose text is exactly `text`: each one's href. */
async function linksNamed(page: Page, text: string) {
  return page
    .locator(`${VIEW} a`)
    .evaluateAll((els, t) => els.filter((a) => (a.textContent ?? "").trim() === t).map((a) => ({ href: a.getAttribute("href") })), text);
}

/** The texts of the content area's elements matching `selector`, trimmed. */
async function textsOf(page: Page, selector: string) {
  return page.locator(selector).evaluateAll((els) => els.map((el) => (el.textContent ?? "").trim()));
}

/**
 * The view's table, once it shows: its head's cells, and each other row's
 * cells, each cell's text trimmed. A row is a `.tbl-row`; the head is the
 * one with `.head`.
 */
async function tableOf(page: Page) {
  await page.locator(TABLE).first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
  const rows = await page
    .locator(`${TABLE} .tbl-row`)
    .evaluateAll((els) =>
      els.map((el) => ({ head: el.classList.contains("head"), cells: Array.from(el.children).map((c) => (c.textContent ?? "").trim()) })),
    );
  const head = rows.find((r) => r.head)?.cells ?? [];
  const body = rows.filter((r) => !r.head).map((r) => r.cells);
  /** One column of the body, by its head's text. */
  const column = (name: string) => {
    const i = head.indexOf(name);
    return i < 0 ? `<no column ${name} in ${JSON.stringify(head)}>` : body.map((cells) => cells[i]);
  };
  return { head, body, column };
}

/**
 * The card a screen shows instead of its data, once it shows: how many there
 * are, its message (its text without its links' text) and its links.
 */
async function cardOf(page: Page) {
  const card = page.locator(CARD);
  await card.first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
  const count = await card.count();
  const read =
    count > 0
      ? await card.first().evaluate((el) => {
          const links = Array.from(el.querySelectorAll("a")).map((a) => ({ href: a.getAttribute("href"), text: (a.textContent ?? "").trim() }));
          const copy = el.cloneNode(true) as Element;
          for (const a of Array.from(copy.querySelectorAll("a"))) a.remove();
          return { message: (copy.textContent ?? "").trim(), links };
        })
      : { message: "", links: [] };
  return { [`${CARD} elements`]: count, "the card's message": read.message, "the card's links": read.links };
}

/** Which of `strings` the page's rendered text contains. */
async function shown(page: Page, strings: string[]): Promise<string[]> {
  const text = await page.locator("body").innerText();
  return strings.filter((s) => text.includes(s));
}

const where = (page: Page) => `current URL ${page.url()}`;
const pathOf = (page: Page) => new URL(page.url()).pathname;

describe("#113 the owner's audit view in the browser", () => {
  it(
    "AV8: the owner reaches the view from the patient screen and sees every kind with its Arabic label, newest first, in clinic time, with the note; each load writes one audit_opened row, a refused write shows the refusal card and no data, an unknown patient shows the not-found card, a therapist has no link and is sent to /dashboard, and a 403 shows the owner-only card",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 1–3 (D5, D6, D7, D9, D12, D14). On main step 1 finds no
        // سجل الاطلاع والتعديل link.
        const { db, server } = ctx;
        const { browser, own1, th1 } = await setup(ctx);
        const fresh = rowWatch(db);
        await fresh();
        const { page, settled } = await signedInPage(browser, server, own1, { timezoneId: "America/New_York" });

        // 1. The patient screen has the owner's link.
        await page.goto(`${server.base}/patients/p1`);
        const name = await textOnceVisible(page, `${VIEW} h3`);
        await settled();
        expect(
          { heading: name, [`links named ${AUDIT_LINK}`]: await linksNamed(page, AUDIT_LINK) },
          `1. own1 on /patients/p1; ${where(page)}`,
        ).toEqual({ heading: P1_NAME, [`links named ${AUDIT_LINK}`]: [{ href: "/patients/p1/audit" }] });
        expect(await fresh(), `1. rows after /patients/p1; ${where(page)}`).toEqual([["c1", "own1", "p1", "patient_opened", null]]);

        // 2. Into the view.
        await page.locator(`${VIEW} a[href="/patients/p1/audit"]`).click({ timeout: 10_000 });
        await page.waitForURL((u) => u.pathname === "/patients/p1/audit", { timeout: 15_000 }).catch(() => {});
        await textOnceVisible(page, `${VIEW} h3`);
        const table = await tableOf(page);
        await settled();
        const times = table.column("الوقت");
        const sessionCells = table.column("الجلسة");
        const timeCell = (Array.isArray(times) ? times[5] : times) ?? "<no sixth row>";
        /** The rows of the session kinds: 09:07, 09:06, 09:05, 09:04, 09:03 and 09:02. */
        const SESSION_ROWS = [2, 3, 4, 6, 7, 8];
        expect(
          {
            path: pathOf(page),
            "new rows": await fresh(),
            headings: await textsOf(page, `${VIEW} h3`),
            "the note is shown": (await textsOf(page, `${VIEW} p.meta`)).includes(NOTE),
            [`links named ${BACK}`]: (await linksNamed(page, BACK)).length,
            heads: table.head,
            "document.documentElement.dir": await page.evaluate(() => document.documentElement.dir),
            [ACTION]: table.column(ACTION),
            "the 09:04:30 row's time": {
              "has ١٢:٠٤": timeCell.includes("١٢:٠٤"),
              "has نوفمبر": timeCell.includes("نوفمبر"),
              "has ٢٠٢٦": timeCell.includes("٢٠٢٦"),
              "has ٠٤:٠٤": timeCell.includes("٠٤:٠٤"),
            },
            "the session kinds' session cells have نوفمبر": SESSION_ROWS.map((i) => (Array.isArray(sessionCells) ? sessionCells[i] ?? "" : sessionCells).includes("نوفمبر")),
            "the table's text matches [A-Za-z]": /[A-Za-z]/.test((await page.locator(TABLE).first().innerText().catch(() => "")) || "<no table>"),
          },
          `2. the view after the click; ${where(page)}; the 09:04:30 row's time cell reads "${timeCell}"`,
        ).toEqual({
          path: "/patients/p1/audit",
          "new rows": [["c1", "own1", "p1", "audit_opened", null]],
          headings: [HEADING],
          "the note is shown": true,
          [`links named ${BACK}`]: 1,
          heads: HEADS,
          "document.documentElement.dir": "rtl",
          [ACTION]: [
            KIND_LABEL.audit_opened,
            KIND_LABEL.patient_opened,
            KIND_LABEL.session_finished,
            KIND_LABEL.report_unsealed,
            KIND_LABEL.report_sealed,
            KIND_LABEL.patient_opened,
            KIND_LABEL.report_changed,
            KIND_LABEL.diagnosis_changed,
            KIND_LABEL.session_opened,
            KIND_LABEL.patient_opened,
            KIND_LABEL.patient_created,
          ],
          "the 09:04:30 row's time": { "has ١٢:٠٤": true, "has نوفمبر": true, "has ٢٠٢٦": true, "has ٠٤:٠٤": false },
          "the session kinds' session cells have نوفمبر": SESSION_ROWS.map(() => true),
          "the table's text matches [A-Za-z]": false,
        });

        // 3. A reload is another view.
        await page.reload();
        await tableOf(page);
        await settled();
        expect(await fresh(), `3. rows after a reload; ${where(page)}`).toEqual([["c1", "own1", "p1", "audit_opened", null]]);

        // 4. While no row can be written: the refusal card, no data, no row.
        await db.query(BREAK);
        await page.reload();
        const refusedCard = await cardOf(page);
        await settled();
        expect(
          {
            ...refusedCard,
            "the page shows": await shown(page, [P1_NAME]),
            [`${TABLE} elements`]: await page.locator(TABLE).count(),
            "new rows": await fresh(),
          },
          `4. /patients/p1/audit while the insert is broken; ${where(page)}`,
        ).toEqual({
          [`${CARD} elements`]: 1,
          "the card's message": OPEN_REFUSED,
          "the card's links": [{ href: "/patients", text: OPEN_RECORDS }],
          "the page shows": [],
          [`${TABLE} elements`]: 0,
          "new rows": [],
        });
        await db.query(REPAIR);
        await page.reload();
        await tableOf(page);
        await settled();
        expect(
          { [`${TABLE} elements`]: await page.locator(TABLE).count(), "new rows": await fresh() },
          `4. /patients/p1/audit after the repair; ${where(page)}`,
        ).toEqual({ [`${TABLE} elements`]: 1, "new rows": [["c1", "own1", "p1", "audit_opened", null]] });

        // 5. An unknown patient.
        await page.goto(`${server.base}/patients/nope/audit`);
        const missing = await cardOf(page);
        await settled();
        expect(
          { [`${CARD} elements`]: missing[`${CARD} elements`], "the card's message": missing["the card's message"], "new rows": await fresh() },
          `5. /patients/nope/audit; ${where(page)}`,
        ).toEqual({ [`${CARD} elements`]: 1, "the card's message": PATIENT_MISSING, "new rows": [] });

        // 6. The back link goes to the patient screen.
        await page.goto(`${server.base}/patients/p1/audit`);
        await tableOf(page);
        await settled();
        expect(await linksNamed(page, BACK), `6. the ${BACK} link; ${where(page)}`).toEqual([{ href: "/patients/p1" }]);
        await fresh();

        // 7. A therapist: no link, and the page sends them to /dashboard.
        const therapist = await signedInPage(browser, server, th1);
        await therapist.page.goto(`${server.base}/patients/p1`);
        const thName = await textOnceVisible(therapist.page, `${VIEW} h3`);
        await therapist.settled();
        const thLinks = await linksNamed(therapist.page, AUDIT_LINK);
        const thHrefLinks = await therapist.page.locator(`${VIEW} a[href="/patients/p1/audit"]`).count();
        await therapist.page.goto(`${server.base}/patients/p1/audit`);
        await therapist.settled();
        expect(
          {
            heading: thName,
            [`links named ${AUDIT_LINK}`]: thLinks,
            'links with href="/patients/p1/audit"': thHrefLinks,
            "after goto /patients/p1/audit": pathOf(therapist.page),
            "th1's audit_opened rows": (await events(db)).filter((r) => r[1] === "th1" && r[3] === "audit_opened"),
          },
          `7. th1; ${where(therapist.page)}`,
        ).toEqual({
          heading: P1_NAME,
          [`links named ${AUDIT_LINK}`]: [],
          'links with href="/patients/p1/audit"': 0,
          "after goto /patients/p1/audit": "/dashboard",
          "th1's audit_opened rows": [],
        });
        await fresh();

        // 8. The client's 403 card: the API answer is faked in own1's context.
        const isView = (url: URL) => url.pathname === "/api/patients/p1/audit";
        await page.route(isView, (route) =>
          route.fulfill({
            status: 403,
            contentType: "application/json",
            headers: { "cache-control": "no-store" },
            body: JSON.stringify({ error: "forbidden" }),
          }),
        );
        await page.goto(`${server.base}/patients/p1/audit`);
        const forbiddenCard = await cardOf(page);
        await settled();
        const result8 = {
          [`${CARD} elements`]: forbiddenCard[`${CARD} elements`],
          "the card's message": forbiddenCard["the card's message"],
          "the page shows": await shown(page, [P1_NAME]),
          [`${TABLE} elements`]: await page.locator(TABLE).count(),
          "new rows": await fresh(),
        };
        await page.unroute(isView);
        expect(result8, `8. /patients/p1/audit with the API answering 403; ${where(page)}`).toEqual({
          [`${CARD} elements`]: 1,
          "the card's message": OWNER_ONLY,
          "the page shows": [],
          [`${TABLE} elements`]: 0,
          "new rows": [],
        });
      }),
    TIMEOUT,
  );
});
