import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, signIn, withServerOnFreshDb, type Server, type TestDb } from "./pg/harness.mjs";

// T7 of #134 (new clinics start on a 30-day trial), in a real browser against
// `next start` on a fresh database, written before the implementation, in a
// separate session, from the approved spec (v3). PR 134-0 ships it with no app
// code, so it is red on main by design, until 134a merges.
//
// What it does on main: there is no `[data-trial-banner]` element on
// /dashboard, so (a)'s banner count is 0, not 1.
//
// #137 (PR 137-0, tests only): the owner's trial line gains a link. Its text is
// now `${TRIAL_OWNER} عرض الاشتراك والفواتير` and the banner holds one link
// whose href path is `/subscription`; the therapist's banner still has none.
// T7 is red on main by design, until 137a merges: on main the owner line is
// TRIAL_OWNER alone and the banner has no link ("owner text" and "links"
// differ, "link path" is null).
//
// The test starts one server on a fresh database (the harness's
// `withServerOnFreshDb`), inserts c2 as admin, makes it a trial the way a new
// clinic starts (a founder write with a reason, as admin, in one transaction)
// and signs accounts in with SQL (`signIn`), handing their tokens to the
// browser as the mada_session cookie. Every later status or date change is the
// same kind of founder write, with a reason.
//
// The expected days are computed here, not by lib/trial.ts: the Riyadh
// calendar date of the end minus the Riyadh calendar date of the moment, read
// just before and just after the page load; either is accepted, so a midnight
// crossing can't flake the test. The Arabic strings are copied from D8 and D9
// as literal characters. The browser (pg-signed-out-client's D10): playwright's
// bundled Chromium headless shell, else the installed Google Chrome, else the
// test fails with both errors and the fix. It is never skipped.

const TIMEOUT = SERVER_START_MS + 120_000;

const DAY = 86_400_000;
const RIYADH = 3 * 3_600_000;
const REASON = "اختبار";

const TRIAL_ENDED = "انتهت الفترة التجريبية للعيادة.";
const TRIAL_OWNER = "للاشتراك في خطة مدفوعة تواصل مع فريق مدى.";
const SUBSCRIPTION_LINK = "عرض الاشتراك والفواتير";
const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const toArabic = (n: number) => String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);
/** The banner's first line for n days left; zero or less is the ended line. */
const trialText = (n: number) => (n >= 1 ? `العيادة في الفترة التجريبية. الأيام المتبقية: ${toArabic(n)}.` : TRIAL_ENDED);

/** The Riyadh calendar date of an instant, as a day number. */
const riyadhDay = (ms: number) => Math.floor((ms + RIYADH) / DAY);
const daysLeft = (end: number, now: number) => riyadhDay(end) - riyadhDay(now);

const TRIAL_SEL = "[data-trial-banner]";
const TRIAL_OWNER_SEL = "[data-trial-owner]";
const READ_ONLY_SEL = "[data-read-only-banner]";

/** Launches Chromium per D10. */
async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #134 test.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

type Ctx = { db: TestDb; server: Server; defer: (cleanup: () => unknown) => void };

/** The founder's hand edit, as admin, in one transaction, with a reason: `set` is the SET list after the reason. */
async function founder(db: TestDb, clinicId: string, set: string, params: unknown[] = []) {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET reason = $1, ${set} WHERE clinic_id = $2`, [REASON, clinicId, ...params]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** A subscription's end as epoch milliseconds. */
async function endOf(db: TestDb, clinicId: string): Promise<number> {
  const r = await db.query(
    `SELECT floor(extract(epoch FROM current_period_end) * 1000)::float8 AS e FROM subscriptions WHERE clinic_id = $1`,
    [clinicId],
  );
  return r[0].e as number;
}

/** A browser page with the session token as the mada_session cookie. The browser is closed in a deferred cleanup. */
async function openPage({ server, defer }: Ctx, token: string, browser?: Browser): Promise<{ page: Page; browser: Browser; ctx: BrowserContext }> {
  const b = browser ?? (await launchBrowser());
  if (browser === undefined) defer(() => b.close());
  const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
  return { page: await ctx.newPage(), browser: b, ctx };
}

/** What the page shows of the trial banner right now, without waiting. */
async function trialOf(page: Page) {
  const banner = page.locator(TRIAL_SEL);
  const owner = page.locator(TRIAL_OWNER_SEL);
  const count = await banner.count();
  return {
    banners: count,
    visible: count > 0 ? await banner.first().isVisible() : false,
    "first p": (await page.locator(`${TRIAL_SEL} p`).count()) > 0 ? await page.locator(`${TRIAL_SEL} p`).first().textContent() : null,
    owners: await owner.count(),
    "owner text": (await owner.count()) > 0 ? await owner.first().textContent() : null,
    links: await page.locator(`${TRIAL_SEL} a`).count(),
    "link path": await linkPath(page),
  };
}

/** The path of the trial banner's first link's href, or null when there is none. */
async function linkPath(page: Page): Promise<string | null> {
  const link = page.locator(`${TRIAL_SEL} a`);
  if ((await link.count()) === 0) return null;
  const href = await link.first().getAttribute("href");
  return href === null ? null : new URL(href, page.url()).pathname;
}

const NO_BANNER = { banners: 0, visible: false, "first p": null, owners: 0, "owner text": null, links: 0, "link path": null };

/**
 * Loads `url`, and gives what the trial banner shows with the clock read just
 * before and just after the load, so the days it may show are both counted.
 */
async function loadAndRead(page: Page, url: string, end: number) {
  const before = Date.now();
  await page.goto(url);
  const shown = await trialOf(page);
  const after = Date.now();
  return { shown, accepted: [...new Set([daysLeft(end, before), daysLeft(end, after)])].map(trialText) };
}

const where = (page: Page) => `current URL ${page.url()}`;

describe("#134 the trial banner in the browser", () => {
  it(
    "T7: a trialing clinic shows its days left to every staff page load and the owner line to owners only, never with a link; an ended trial says so; a comped clinic shows nothing; a read_only clinic shows only the read-only banner",
    () =>
      withServerOnFreshDb(async (ctx) => {
        // Done-when 3. On main there is no [data-trial-banner] on /dashboard.
        const { db, server } = ctx;
        await migrate(server.base);
        await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', 'عيادة الاختبار الثانية', '2026-12-01T09:00:00.000Z')`);
        // c2 is a trial, as a new clinic starts: seats 3, the end at 00:00
        // Riyadh 30 dates after the start's date. (On 134a this changes
        // nothing; the write is the founder's, with a reason.)
        await founder(
          db,
          "c2",
          `status = 'trialing', seats = 3,
           current_period_end = (((current_period_start AT TIME ZONE 'Asia/Riyadh')::date + 30)::timestamp AT TIME ZONE 'Asia/Riyadh')`,
        );
        const o2 = await signIn(server.base, db, { clinicId: "c2", role: "owner" });
        const t2 = await signIn(server.base, db, { clinicId: "c2", role: "therapist" });
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });

        const owner = await openPage(ctx, o2.token);
        const therapist = await openPage(ctx, t2.token, owner.browser);
        const comped = await openPage(ctx, o1.token, owner.browser);

        const seen: Record<string, unknown> = {};
        const want: Record<string, unknown> = {};
        const note = (label: string, got: unknown, expected: unknown) => {
          seen[label] = got;
          want[label] = expected;
        };
        /** Notes a trial banner whose first line may be any of `accepted`, with the owner line as given. */
        const noteBanner = (label: string, read: { shown: Awaited<ReturnType<typeof trialOf>>; accepted: string[] }, ownerLine: boolean) => {
          const { "first p": first, ...rest } = read.shown;
          note(label, { ...rest, "first p in the accepted set": first !== null && read.accepted.includes(first) }, {
            banners: 1,
            visible: true,
            owners: ownerLine ? 1 : 0,
            "owner text": ownerLine ? `${TRIAL_OWNER} ${SUBSCRIPTION_LINK}` : null,
            links: ownerLine ? 1 : 0,
            "link path": ownerLine ? "/subscription" : null,
            "first p in the accepted set": true,
          });
        };

        // (a) The owner on /dashboard.
        const end = await endOf(db, "c2");
        noteBanner("(a) o2 on /dashboard", await loadAndRead(owner.page, `${server.base}/dashboard`, end), true);

        // (b) The therapist on /patients: the same text, no owner line.
        noteBanner("(b) t2 on /patients", await loadAndRead(therapist.page, `${server.base}/patients`, end), false);

        // (c) The end is 00:00 Riyadh tomorrow: one day left, whatever the time of day.
        const tomorrow = (riyadhDay(Date.now()) + 1) * DAY - RIYADH;
        await founder(db, "c2", `current_period_end = to_timestamp($3::float8 / 1000.0)`, [tomorrow]);
        const c = await loadAndRead(owner.page, `${server.base}/dashboard`, tomorrow);
        noteBanner("(c) o2 after the end is 00:00 Riyadh tomorrow", c, true);
        // Not at a midnight crossing: both reads agree, and the text is "1 day left".
        if (c.accepted.length === 1) note("(c) the text when no midnight was crossed", c.shown["first p"], trialText(1));

        // (d) The period ended a minute ago, still trialing: the ended line.
        await founder(
          db,
          "c2",
          `current_period_start = now() - interval '2 days', current_period_end = now() - interval '1 minute'`,
        );
        const d = await loadAndRead(owner.page, `${server.base}/dashboard`, await endOf(db, "c2"));
        noteBanner("(d) o2 after the trial ended", d, true);
        note("(d) the first line", d.shown["first p"], TRIAL_ENDED);

        // (e) c1 is comped: no trial banner.
        await comped.page.goto(`${server.base}/dashboard`);
        note("(e) o1 on /dashboard, c1 comped", await trialOf(comped.page), NO_BANNER);

        // (f) c2 is read_only: the read-only banner and no trial banner.
        await founder(db, "c2", `status = 'read_only'`);
        await owner.page.goto(`${server.base}/dashboard`);
        note("(f) o2, c2 read_only: the trial banner", await trialOf(owner.page), NO_BANNER);
        note("(f) o2, c2 read_only: read-only banners", await owner.page.locator(READ_ONLY_SEL).count(), 1);

        // (g) c2 is comped again, with its end kept: no banner of either kind.
        await founder(db, "c2", `status = 'comped'`);
        await owner.page.goto(`${server.base}/dashboard`);
        note("(g) o2, c2 comped with an end: the trial banner", await trialOf(owner.page), NO_BANNER);
        note("(g) o2, c2 comped with an end: read-only banners", await owner.page.locator(READ_ONLY_SEL).count(), 0);

        expect(seen, `${where(owner.page)}; ${where(therapist.page)}; ${where(comped.page)}`).toEqual(want);
      }),
    TIMEOUT,
  );
});
