import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb } from "./pg/harness.mjs";

// #266 (PR 266-0), T1-T4: in a real browser against `next start`, the recording
// consent dialog says what the code does with the audio. Spec: the spec comment
// on #266.
//
// Red on main by design until 266a merges: T1-T3 read the old bullets 2-4. T4
// guards the title, checkbox, buttons and consent gate, and passes on main.
//
// One server and browser for the file. The draft session never gets consent,
// so the mic opens the dialog. `page.route` answers GET /api/stt with the real
// status and only ready, reason, selected, chain, keepsAudioLocal and
// providerLabel overridden; the local label is the server's own.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome, else the tests fail with both errors. Never skipped.

const MIC = ".voice .mic";
const PICK = ".voice .stt-pick";
const MODAL = ".modal";
const TEXT = ".modal .consent-text";

const BULLET_1 = "• يُسجَّل صوت الجلسة عبر ميكروفون هذا الجهاز.";
const BULLET_2 = "• يُرفَع التسجيل تباعاً إلى خادم مدى أثناء الجلسة.";
const BULLET_3_LOCAL =
  "• يُحوَّل الصوت إلى نص على خادم مدى نفسه (Whisper محلي) دون إرساله لأي خدمة خارجية، ويُحفَظ النص في ملف الجلسة.";
const bullet3Hosted = (chain: string) =>
  `• يُرسَل الصوت إلى مزوّد التفريغ (${chain}) لتحويله إلى نص، ويُحفَظ النص في ملف الجلسة.`;
const BULLET_4 =
  "• يُحذف من خادم مدى صوت كل مقطع من التسجيل بعد تحويله إلى نص، وكذلك المقطع الصامت أو غير المفهوم. أما المقطع الذي يتعذّر تحويله فيُحفَظ ٧ أيام من رفعه على الأكثر ثم يُحذف.";

interface SttOverride {
  selected: string;
  chain: string[];
  keepsAudioLocal: boolean;
  providerLabel: string;
}

const OPENAI_ONLY: SttOverride = {
  selected: "openai",
  chain: ["OpenAI"],
  keepsAudioLocal: false,
  providerLabel: "OpenAI",
};

async function launchBrowser(): Promise<Browser> {
  try {
    return await chromium.launch();
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome" });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #266 tests.\n" +
          `  chromium.launch(): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome" }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

describe("#266: the recording consent dialog (browser)", () => {
  let bctx: BrowserContext;
  let sessionUrl: string;
  let sttUrl: string;
  let realStt: Record<string, unknown>;
  let localLabel: string;
  let release: () => void = () => {};
  let fixture: Promise<unknown> = Promise.resolve();

  beforeAll(async () => {
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await new Promise<void>((ready, failed) => {
      // The harness's callback stays open until afterAll, then it cleans up.
      fixture = withServerOnFreshDb(async ({ db, server, defer }) => {
        const { cookie, token } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const draft = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId: "p1" } });
        expect(draft.status, JSON.stringify(draft.body)).toBe(201);
        const stt = await request(server.base, "GET", "/api/stt", { cookie });
        expect(stt.status, JSON.stringify(stt.body).slice(0, 300)).toBe(200);
        realStt = stt.body as Record<string, unknown>;
        const local = (realStt.providers as { key: string; label: string }[]).find((p) => p.key === "local");
        expect(local?.label, "precondition: the server lists a local provider").toBeTruthy();
        localLabel = local!.label;

        const browser = await launchBrowser();
        defer(() => browser.close());
        bctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        await bctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
        sessionUrl = `${server.base}/session?id=${draft.body.session.id as string}`;
        sttUrl = `${server.base}/api/stt`;
        ready();
        await released;
      });
      fixture.catch(failed);
    });
  }, SERVER_START_MS + 60_000);

  afterAll(async () => {
    release();
    await fixture;
  });

  /** A fresh page on the draft with this STT status, the consent dialog open. */
  async function withDialog(override: SttOverride, fn: (page: Page, consentPosts: string[]) => Promise<void>) {
    const page = await bctx.newPage();
    try {
      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));
      const consentPosts: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && new URL(r.url()).pathname.endsWith("/consent")) consentPosts.push(r.url());
      });
      const body = JSON.stringify({ ...realStt, ready: true, reason: null, ...override });
      await page.route(sttUrl, (route) => route.fulfill({ status: 200, contentType: "application/json", body }));
      await page.goto(sessionUrl);
      // The picker renders only once the status has arrived.
      await page.locator(PICK).waitFor({ state: "visible", timeout: 20_000 });
      await page.locator(MIC).click();
      await page.locator(TEXT).waitFor({ state: "visible", timeout: 10_000 });
      await fn(page, consentPosts);
      expect(pageErrors, "page errors").toEqual([]);
    } finally {
      await page.close();
    }
  }

  async function consentLines(page: Page): Promise<string[]> {
    const text = await page.locator(TEXT).innerText();
    return text
      .split("\n")
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter((l) => l !== "");
  }

  it("T1: one hosted provider: the four lines name only it", async () => {
    await withDialog(OPENAI_ONLY, async (page) => {
      expect(await consentLines(page)).toEqual([BULLET_1, BULLET_2, bullet3Hosted("OpenAI"), BULLET_4]);
    });
  }, 60_000);

  it("T2: an auto chain of three: every provider in order, the local one as Mada's server", async () => {
    const override: SttOverride = {
      selected: "auto",
      chain: ["OpenAI", "Groq", localLabel],
      keepsAudioLocal: false,
      providerLabel: "OpenAI",
    };
    await withDialog(override, async (page) => {
      expect(await consentLines(page)).toEqual([
        BULLET_1,
        BULLET_2,
        bullet3Hosted("OpenAI، وعند تعذّره Groq، وعند تعذّره خادم مدى"),
        BULLET_4,
      ]);
    });
  }, 60_000);

  it("T3: local only: the local bullet, no outside provider", async () => {
    const override: SttOverride = {
      selected: "local",
      chain: [localLabel],
      keepsAudioLocal: true,
      providerLabel: localLabel,
    };
    await withDialog(override, async (page) => {
      expect(await consentLines(page)).toEqual([BULLET_1, BULLET_2, BULLET_3_LOCAL, BULLET_4]);
    });
  }, 60_000);

  it("T4: title, checkbox, buttons and the consent gate are unchanged", async () => {
    await withDialog(OPENAI_ONLY, async (page, consentPosts) => {
      const modal = page.locator(MODAL);
      expect((await modal.locator("h3").innerText()).trim()).toBe("موافقة المريض على التسجيل");
      expect((await modal.locator(".consent-check").innerText()).trim()).toBe(
        "أؤكّد أنني أوضحت ذلك للمريض وحصلت على موافقته قبل بدء التسجيل.",
      );
      const buttons = modal.locator(".actions button");
      expect((await buttons.allInnerTexts()).map((t) => t.trim())).toEqual(["بدء التسجيل", "إلغاء"]);

      expect(await buttons.nth(0).isDisabled(), "start is disabled before the box is ticked").toBe(true);
      await modal.locator(".consent-check input").check();
      expect(await buttons.nth(0).isEnabled(), "start is enabled once ticked").toBe(true);

      await buttons.nth(1).click();
      await modal.waitFor({ state: "detached", timeout: 5000 });
      await page.waitForTimeout(500);
      expect(consentPosts, "consent POSTs after cancel").toEqual([]);
    });
  }, 60_000);
});
