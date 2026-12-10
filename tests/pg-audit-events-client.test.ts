import { createHash, randomBytes } from "node:crypto";
import { chromium, type Browser, type Page } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, request, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// AE8 of #111 (record who opens a patient's data), in a real browser against
// `next start` on a fresh database, written before the implementation, in a
// separate session, from the approved spec (v2, with the approval's
// amendments). PR 111-0 ships it with no app code and no migration, so it is
// red on main by design, until 111a merges: on main step 1's `events` is
// { error: "42P01" }, because there is no audit_events table. AE1–AE7 and AE9
// are in pg-audit-events.test.ts.
//
// The test starts its own server on a fresh database (the harness's
// `withServerOnFreshDb`). As admin it adds the account th1, a c1 therapist,
// and a session for it through the real auth_session_create, and hands the
// token to the browser as the mada_session cookie. Through the API as th1 it
// makes a draft sA for p1, then a draft sB for p3, and as admin moves sA's
// "createdAt" back to 2000 so sB is the draft /session opens (checked in
// SQL: `listSessions` orders by a millisecond "createdAt" with no tie-break).
//
// No screen sends GET /api/sessions (the only client request to that path is
// the patient screen's POST), so the session list's rows add nothing to the
// counts below.
//
// `events(db)` is, as admin, SELECT clinic_id, staff_id, patient_id, kind,
// session_id FROM audit_events ORDER BY id, or { error: <SQLSTATE> } when the
// query fails. A row is written [clinic, account, patient, kind, session].
// Rows are read after the network is idle: no request in flight for 700 ms,
// counted on the page's own request events, because a switch inside the
// mounted wizard is not a page load.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome (`channel: "chrome"`), else the test fails with
// both errors and the fix. It is never skipped.

const TIMEOUT = SERVER_START_MS + 120_000;

/** The fixed "createdAt" of the account the test adds. */
const CREATED_AT = "2026-12-01T09:00:00.000Z";

/** The seed's patients. */
const P1_NAME = "محمد عبدالله العتيبي";
const P2_NAME = "سارة أحمد الزهراني";
const P3_NAME = "فهد سعد القحطاني";

/** What both screens say when an open is refused because its row can't be written (#111 D13, Q4). */
const OPEN_REFUSED = "تعذّر فتح بيانات المريض الآن. حاول مرة أخرى بعد قليل.";
/** The link under it, as in the existing "missing" card. */
const OPEN_RECORDS = "فتح سجل المرضى";
/** What the two screens say today for any failed load. */
const PATIENT_MISSING = "المريض غير موجود";
const SESSION_MISSING = "الجلسة غير موجودة";

const CONTINUE_DRAFT = "متابعة الجلسة الجارية (مسودّة)";
const SAVED = "حُفظ تلقائياً";
/** The wizard's steps after the first, in order. */
const LATER_STEPS = ["الخطة والتمارين", "التقرير", "نشرة المريض"];

/** The two spans in the wizard's top bar: index 0 the therapist, index 1 the save hint. */
const HINT = ".view > div.no-print:first-child > span.meta";
/** The sidebar's link to /session; its label appears twice on the page. */
const SIDEBAR = 'a.nav-item[href="/session"]';
const CARD = ".view .card";
const wizardLink = (patientId: string) => `.view a[href="/patients/${patientId}"]`;

/** AE5's first break: no row can be inserted. */
const BREAK = `ALTER TABLE audit_events ADD CONSTRAINT ae_refuse CHECK (false) NOT VALID`;
const REPAIR = `ALTER TABLE audit_events DROP CONSTRAINT ae_refuse`;

/** Launches Chromium: the bundled one, else Google Chrome. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #111 test.\n" +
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
type Events = EventRow[] | { error: string };

/** Every audit row, as admin, in id order; `{ error: <SQLSTATE> }` when the query fails. */
async function events(db: TestDb): Promise<Events> {
  try {
    return (await db.query(`SELECT clinic_id, staff_id, patient_id, kind, session_id FROM audit_events ORDER BY id`)).map(
      (r): EventRow => [r.clinic_id, r.staff_id, r.patient_id, r.kind, r.session_id],
    );
  } catch (e) {
    const err = e as { code?: string; message: string };
    return { error: err.code ?? err.message };
  }
}

const patientOpened = (patient: string): EventRow => ["c1", "th1", patient, "patient_opened", null];
const sessionOpened = (patient: string, session: string): EventRow => ["c1", "th1", patient, "session_opened", session];

/** The rows the test expects in the table so far, in order. */
function ledger() {
  const rows: EventRow[] = [];
  return {
    /** Adds the rows a step writes, and gives every row expected so far. */
    plus(...more: EventRow[]): EventRow[] {
      rows.push(...more);
      return [...rows];
    },
    now: (): EventRow[] => [...rows],
  };
}

/* ─── Setup ────────────────────────────────────────────────────────────── */

/** sha256 of the cookie token, as #46 D3 defines it (the harness's rule). */
const tokenHash = (token: string) => createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");

async function createDraft(server: Server, cookie: string, patientId: string): Promise<string> {
  const res = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId } });
  expect(res.status, `POST /api/sessions ${patientId}: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(201);
  return res.body.session.id as string;
}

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
 * The setup: th1 added as admin and signed in; drafts sA (p1) and sB (p3)
 * made through the API as th1; sA's "createdAt" moved back so sB is the top
 * draft (checked in SQL); and a signed-in page whose requests are counted.
 * Not navigated yet. The browser is closed in a deferred cleanup.
 */
async function setup(ctx: Ctx) {
  const { db, server } = ctx;
  await migrate(server.base);
  await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ('th1', 'د. ليلى الحربي', NULL, 'th1@ae8.test', $1)`, [
    CREATED_AT,
  ]);
  await db.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ('th1', 'c1', 'therapist', $1)`, [CREATED_AT]);
  const token = randomBytes(32).toString("base64url");
  await db.query(`SELECT auth_session_create($1, 'th1')`, [tokenHash(token)]);
  const cookie = `mada_session=${token}`;

  const sA = await createDraft(server, cookie, "p1");
  const sB = await createDraft(server, cookie, "p3");
  await db.query(`UPDATE sessions SET "createdAt" = '2000-01-01T00:00:00.000Z' WHERE id = $1`, [sA]);
  const top = await db.query(
    `SELECT id FROM sessions WHERE clinic_id='c1' AND status='draft' ORDER BY "createdAt" COLLATE "C" DESC LIMIT 1`,
  );
  expect(
    top.map((r) => r.id),
    `precondition: sB (${sB}) is the top draft, not sA (${sA})`,
  ).toEqual([sB]);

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
  return { page, sA, sB, idle, settled };
}

/* ─── Reading the page ─────────────────────────────────────────────────── */

/** The save hint's trimmed text; a marker string when the wizard's top bar isn't there. */
async function hintText(page: Page): Promise<string> {
  const n = await page.locator(HINT).count();
  if (n !== 2) return `<${HINT} count ${n}, not 2>`;
  return ((await page.locator(HINT).nth(1).textContent()) ?? "").trim();
}

/** A locator's text once it shows, waiting up to 15 s; null when it never does. */
async function textOnceVisible(page: Page, selector: string): Promise<string | null> {
  const el = page.locator(selector);
  await el.first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
  return (await el.count()) > 0 ? ((await el.first().textContent()) ?? "").trim() : null;
}

/**
 * The card a screen shows instead of its data, once it shows: how many
 * there are, the first one's text split into the refusal sentence and what
 * follows it (the whole text, unsplit, when it doesn't start with the
 * sentence), whether that text has a Latin letter, and its links.
 */
async function cardOf(page: Page) {
  const card = page.locator(CARD);
  await card.first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
  const count = await card.count();
  const text = count > 0 ? ((await card.first().textContent()) ?? "").trim() : "";
  const links =
    count > 0
      ? await card
          .first()
          .locator("a")
          .evaluateAll((els) => els.map((a) => ({ href: a.getAttribute("href"), text: (a.textContent ?? "").trim() })))
      : [];
  return {
    [`${CARD} elements`]: count,
    "the card's text": text.startsWith(OPEN_REFUSED) ? [OPEN_REFUSED, text.slice(OPEN_REFUSED.length).trim()] : [text],
    "the card's text matches [A-Za-z]": /[A-Za-z]/.test(text),
    "the card's links": links,
  };
}

/** The refusal card: the sentence, then the link's text and nothing else, in Arabic. */
const REFUSAL_CARD = {
  [`${CARD} elements`]: 1,
  "the card's text": [OPEN_REFUSED, OPEN_RECORDS],
  "the card's text matches [A-Za-z]": false,
  "the card's links": [{ href: "/patients", text: OPEN_RECORDS }],
};

/** Which of `strings` the page's rendered text contains. */
async function shown(page: Page, strings: string[]): Promise<string[]> {
  const text = await page.locator("body").innerText();
  return strings.filter((s) => text.includes(s));
}

/** Which of `strings` the content area's rendered text contains. */
async function shownInView(page: Page, strings: string[]): Promise<string[]> {
  const text = await page.locator(".view").innerText();
  return strings.filter((s) => text.includes(s));
}

const where = (page: Page) => `current URL ${page.url()}`;

describe("#111 one screen load is one audit row, and a refused open says so (browser)", () => {
  it(
    "AE8: opening the patient screen writes one patient_opened row and opening the session one session_opened row, autosave and the wizard's steps write none and a reload one more; while the row can't be written both screens show the refusal sentence in Arabic in the existing card with no patient data and no row, lists still load, and the next successful load clears it, across a session switch inside the mounted wizard too",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 4 (D1, D11, D13). On main step 1's `events` is
        // { error: "42P01" }.
        const { db, server } = ctx;
        const { page, sA, sB, idle, settled } = await setup(ctx);
        const want = ledger();

        // 1. The patient screen: one load, one row.
        await page.goto(`${server.base}/patients/p1`);
        const heading = await textOnceVisible(page, ".view h3");
        await settled();
        expect(heading, `1. /patients/p1's heading; ${where(page)}`).toBe(P1_NAME);
        expect(await events(db), `1. events after /patients/p1 shows p1's name; ${where(page)}`).toEqual(want.plus(patientOpened("p1")));

        // 2. Into the session from the patient screen: one row more. The
        // name is already on the patient screen, so the URL comes first.
        await page.locator(".view").getByRole("button", { name: CONTINUE_DRAFT }).click({ timeout: 10_000 });
        await page.waitForURL((u) => u.pathname === "/session", { timeout: 15_000 });
        const p1Link = await textOnceVisible(page, wizardLink("p1"));
        await idle();
        expect(
          { search: new URL(page.url()).search, "the wizard's patient link names p1": (p1Link ?? "").includes(P1_NAME) },
          `2. the wizard after the click; its patient link reads "${p1Link}"; ${where(page)}`,
        ).toEqual({ search: `?id=${sA}`, "the wizard's patient link names p1": true });
        expect(await events(db), `2. events once the wizard shows sA; ${where(page)}`).toEqual(want.plus(sessionOpened("p1", sA)));

        // Autosave, and the wizard's other steps, write nothing.
        await page.locator(".view textarea.tall").fill("نص الجلسة", { timeout: 10_000 });
        await page
          .waitForFunction(([sel, text]) => document.querySelectorAll(sel)[1]?.textContent?.trim() === text, [HINT, SAVED] as const, {
            timeout: 15_000,
          })
          .catch(() => {});
        expect(await hintText(page), `2. the save hint after typing in the dialogue box; ${where(page)}`).toBe(SAVED);
        for (const label of LATER_STEPS) {
          // Each step change is saved by a debounced PATCH; wait for it so the
          // count below is taken after the save, not before.
          const saved = page
            .waitForResponse((r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === `/api/sessions/${sA}`, {
              timeout: 15_000,
            })
            .catch(() => null);
          await page.locator(".view .wiz-step", { hasText: label }).click({ timeout: 10_000 });
          await saved;
        }
        await idle();
        expect(await events(db), `2. events after typing and the three steps: no row more; ${where(page)}`).toEqual(want.now());

        // 3. A reload is another open.
        await page.reload();
        await textOnceVisible(page, wizardLink("p1"));
        await settled();
        expect(await events(db), `3. events after a reload; ${where(page)}`).toEqual(want.plus(sessionOpened("p1", sA)));

        // 4. While no row can be written, both screens refuse, and say so.
        await db.query(BREAK);
        await page.goto(`${server.base}/patients/p2`);
        const patientCard = await cardOf(page);
        await settled();
        expect(
          {
            ...patientCard,
            "the page shows": await shown(page, [P2_NAME, PATIENT_MISSING]),
            "document.documentElement.dir": await page.evaluate(() => document.documentElement.dir),
          },
          `4. /patients/p2 while the insert is broken; ${where(page)}`,
        ).toEqual({ ...REFUSAL_CARD, "the page shows": [], "document.documentElement.dir": "rtl" });

        await page.goto(`${server.base}/session?id=${sA}`);
        const sessionCard = await cardOf(page);
        await settled();
        expect(
          { ...sessionCard, "the page shows": await shown(page, [P1_NAME, SESSION_MISSING]) },
          `4. /session?id=sA while the insert is broken; ${where(page)}`,
        ).toEqual({ ...REFUSAL_CARD, "the page shows": [] });
        expect(await events(db), `4. events: no row more; ${where(page)}`).toEqual(want.now());

        // 5. The patient list is not an open, and still loads.
        await page.goto(`${server.base}/patients`);
        await page.locator(".view").getByText(P1_NAME).first().waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
        await settled();
        expect(await shownInView(page, [P1_NAME, P2_NAME, P3_NAME]), `5. /patients while the insert is broken; ${where(page)}`).toEqual([
          P1_NAME,
          P2_NAME,
          P3_NAME,
        ]);

        // 6. Repaired: the same patient screen loads, with its row.
        await db.query(REPAIR);
        await page.goto(`${server.base}/patients/p2`);
        const p2Heading = await textOnceVisible(page, ".view h3");
        await settled();
        expect(p2Heading, `6. /patients/p2's heading after the repair; ${where(page)}`).toBe(P2_NAME);
        expect(await events(db), `6. events after the repair; ${where(page)}`).toEqual(want.plus(patientOpened("p2")));

        // 7. A refusal in the wizard is dropped by a switch to another
        // session and cleared by a successful load; the wizard stays mounted
        // through both.
        await db.query(BREAK);
        await page.goto(`${server.base}/session?id=${sA}`);
        const refused = await cardOf(page);
        await settled();
        expect(refused, `7. /session?id=sA while the insert is broken again; ${where(page)}`).toEqual(REFUSAL_CARD);
        await db.query(REPAIR);

        await page.locator(SIDEBAR).click({ timeout: 10_000 });
        const p3Link = await textOnceVisible(page, wizardLink("p3"));
        await idle();
        expect(
          {
            path: new URL(page.url()).pathname,
            search: new URL(page.url()).search,
            "the wizard's patient link names p3": (p3Link ?? "").includes(P3_NAME),
            "the view shows": await shownInView(page, [OPEN_REFUSED]),
          },
          `7. after the sidebar link to /session (sB); the patient link reads "${p3Link}"; ${where(page)}`,
        ).toEqual({ path: "/session", search: "", "the wizard's patient link names p3": true, "the view shows": [] });
        expect(await events(db), `7. events once the wizard shows sB; ${where(page)}`).toEqual(want.plus(sessionOpened("p3", sB)));

        await page.goBack();
        const backLink = await textOnceVisible(page, wizardLink("p1"));
        await idle();
        expect(
          {
            path: new URL(page.url()).pathname,
            search: new URL(page.url()).search,
            "the wizard's patient link names p1": (backLink ?? "").includes(P1_NAME),
            "the view shows": await shownInView(page, [OPEN_REFUSED]),
          },
          `7. after going back to /session?id=sA; the patient link reads "${backLink}"; ${where(page)}`,
        ).toEqual({ path: "/session", search: `?id=${sA}`, "the wizard's patient link names p1": true, "the view shows": [] });
        expect(await events(db), `7. events once the wizard shows sA again; ${where(page)}`).toEqual(want.plus(sessionOpened("p1", sA)));
      }),
    TIMEOUT,
  );
});
