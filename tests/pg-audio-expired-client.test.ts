import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, request, signIn, withServerOnFreshDb } from "./pg/harness.mjs";

// #265 (PR 265a-0), T5: in a real browser against `next start`, the session
// screen shows the expired-audio message after the retry button is clicked
// for a piece whose audio file is gone. Spec: .orchestrator/spec-265-v3.md.
//
// Red on main by design until 265a merges: the retry re-runs the piece and the
// alert note shows the "unavailable" message, not the D2 message.
//
// Setup, as in tests/pg-session-switch-recording.test.ts: Chrome's fake
// microphone; `page.route` answers GET /api/stt with `ready: true` (the
// harness pins transcription to openai with an empty key, so the real status
// is not ready); no key, so every uploaded segment fails "unavailable" and
// keeps its file. Nothing else is faked: the recorder, the segment PUTs, the
// retry POST and the poll of GET /api/recordings/<id> are real.
//
// The browser: playwright's bundled Chromium headless shell, else the
// installed Google Chrome, else the test fails with both errors. Never skipped.

/** The D2 message, typed once. Diacritics, Arabic comma and the digit are part of it. */
const AUDIO_EXPIRED_MESSAGE =
  "انتهت مدة حفظ الملف الصوتي لهذا المقطع (٧ أيام من رفعه) فحُذف، ولا يمكن إعادة تفريغه. اكتب ما قيل فيه يدوياً.";

const MIC = ".voice .mic";
const START = "بدء التسجيل";
const STOP = "إيقاف التسجيل";
const NOTE = '.voice-note[role="alert"]';
const RETRY = ".voice .btn-danger";

async function launchBrowser(): Promise<Browser> {
  const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"];
  try {
    return await chromium.launch({ args });
  } catch (bundled) {
    try {
      return await chromium.launch({ channel: "chrome", args });
    } catch (chrome) {
      throw new Error(
        "could not launch a browser for the #265 tests.\n" +
          `  chromium.launch({ args }): ${(bundled as Error).message}\n` +
          `  chromium.launch({ channel: "chrome", args }): ${(chrome as Error).message}\n` +
          "Fix: run `npx playwright install chromium`, or install Google Chrome.",
      );
    }
  }
}

/** Polls `read` until `ok` or `ms` passes; returns the last value. */
async function pollFor<T>(read: () => Promise<T> | T, ok: (v: T) => boolean, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("#265: the session screen shows the expired-audio message (browser)", () => {
  // T5. Red on main: the note shows the "unavailable" message.
  it(
    "T5: after the retry button, the alert note equals the expired-audio message",
    () =>
      withServerOnFreshDb(async ({ db, server, defer }) => {
        const { cookie, token } = await signIn(server.base, db, { clinicId: "c1", role: "therapist" });
        const draft = await request(server.base, "POST", "/api/sessions", { cookie, body: { patientId: "p1" } });
        expect(draft.status, JSON.stringify(draft.body)).toBe(201);
        const sessionId = draft.body.session.id as string;
        const consent = await request(server.base, "POST", `/api/sessions/${sessionId}/consent`, { cookie });
        expect(consent.status, JSON.stringify(consent.body)).toBe(200);
        const stt = await request(server.base, "GET", "/api/stt", { cookie });
        expect(stt.status, JSON.stringify(stt.body).slice(0, 300)).toBe(200);
        const sttBody = { ...(stt.body as Record<string, unknown>), ready: true, reason: null };

        const browser = await launchBrowser();
        defer(() => browser.close());
        const bctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ["microphone"] });
        await bctx.addCookies([{ name: "mada_session", value: token, url: server.base }]);
        const page = await bctx.newPage();
        const pageErrors: string[] = [];
        page.on("pageerror", (e) => pageErrors.push(e.message));
        await page.route(`${server.base}/api/stt`, (route) =>
          route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(sttBody) }),
        );

        await page.goto(`${server.base}/session?id=${sessionId}`);
        await page.locator(MIC).waitFor({ state: "visible", timeout: 20_000 });
        expect(await page.locator(MIC).isEnabled(), "precondition: the mic is enabled").toBe(true);
        expect(await page.locator(MIC).getAttribute("aria-label"), "precondition: the mic is idle").toBe(START);

        // Record about 2 s, then stop.
        const created = page.waitForResponse(
          (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/recordings",
          { timeout: 15_000 },
        );
        await page.locator(MIC).click();
        const res = await created;
        expect(res.status(), "POST /api/recordings").toBe(201);
        const rid = ((await res.json()) as { id: string }).id;
        await pollFor(
          () => page.locator(MIC).getAttribute("aria-label"),
          (l) => l === STOP,
          5000,
        );
        await page.waitForTimeout(2000);
        await page.locator(MIC).click();

        // The segment fails "unavailable" and keeps its file.
        await page.locator(RETRY).waitFor({ state: "visible", timeout: 30_000 });
        expect(await page.locator(RETRY).textContent(), "the retry button").toContain("تعذّر تفريغ");
        const dir = path.join(server.dataDir, "recordings", rid);
        const files = existsSync(dir) ? readdirSync(dir) : [];
        expect(files.length, `precondition: the failed segment's file is on disk in ${dir}`).toBeGreaterThan(0);
        for (const f of files) rmSync(path.join(dir, f), { force: true });
        expect(readdirSync(dir), "precondition: the files are deleted").toEqual([]);

        await page.locator(RETRY).click();

        const shown = await pollFor(
          async () => ((await page.locator(NOTE).first().textContent({ timeout: 500 }).catch(() => null)) ?? "").trim(),
          (t) => t === AUDIO_EXPIRED_MESSAGE,
          10_000,
        );
        expect(shown, "the alert note's text").toBe(AUDIO_EXPIRED_MESSAGE);
        expect(pageErrors, "page errors").toEqual([]);
      }),
    SERVER_START_MS + 120_000,
  );
});
