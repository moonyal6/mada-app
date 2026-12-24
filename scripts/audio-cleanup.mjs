// Audio cleanup caller (#265): sends POST /api/audio/cleanup to the app. The
// deletion runs inside the app, because the audio is on the app service's
// volume, which a cron service can't mount. Run hourly by a Railway cron service:
//
//   node scripts/audio-cleanup.mjs
//
// Variables:
//   MADA_APP_URL                the app's public URL, http:// or https://
//   MADA_AUDIO_CLEANUP_SECRET   the bearer secret, at least 32 characters
//   SENTRY_DSN                  optional; never validated
//
// CLI contract:
//  - Exit 2: MADA_APP_URL or MADA_AUDIO_CLEANUP_SECRET missing or not usable.
//    Nothing was sent. stdout is empty, stderr is one fixed line.
//  - Exit 1: the app could not be reached, answered something other than 200,
//    answered 200 without a usable report, or the report has
//    failed + clinics_failed > 0. stdout is empty, except for the last case,
//    where it is the app's body.
//  - Exit 0: the app answered 200 and nothing failed. stdout is the app's body
//    as one line.
//
// Rules this file keeps:
//  - The URL and the secret are never printed or sent anywhere except as the
//    request's URL and Authorization header. Every stderr line and every Sentry
//    message is a fixed text; the only variable parts are a status number and an
//    error code that matched ^[A-Z0-9_]{1,40}$. A caught error is never printed.
//  - Sentry gets no breadcrumbs (the fetch breadcrumb carries the URL) and no PII.
//  - A redirect is not followed, so the bearer never goes anywhere else.
//  - The 600 s timeout covers reading the body too.
//  - Running it against a local server deletes audio from that server's ./data.

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const TIMEOUT_MS = 600_000;
const SENTRY_FLUSH_MS = 5000;
const MIN_SECRET_LENGTH = 32;
const CONFIG_LINE = "audio-cleanup: MADA_APP_URL or MADA_AUDIO_CLEANUP_SECRET is missing or not usable.";

/**
 * @typedef {{ done?: number, expired?: number, orphaned?: number, kept?: number, failed: number, clinics_failed: number }} Counts
 * @typedef {{ code: number, stderr: string[], stdout: string }} CliResult
 */

/**
 * Loads and initialises Sentry, only when SENTRY_DSN is set.
 * @returns {typeof import("@sentry/nextjs") | null}
 */
function loadSentry() {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return null;
  try {
    const sentry = createRequire(import.meta.url)("@sentry/nextjs");
    sentry.init({
      dsn,
      release: process.env.RAILWAY_GIT_COMMIT_SHA,
      environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? process.env.NODE_ENV,
      sendDefaultPii: false,
      tracesSampleRate: 0,
      beforeBreadcrumb: () => null,
    });
    return sentry;
  } catch {
    return null;
  }
}

/**
 * The app's base URL, trimmed, http(s) only, without trailing slashes.
 * @param {string | undefined} raw
 * @returns {string | null}
 */
function baseUrl(raw) {
  const url = (raw ?? "").trim();
  if (!/^https?:\/\//.test(url)) return null;
  try {
    new URL(url);
  } catch {
    return null;
  }
  return url.replace(/\/+$/, "");
}

/**
 * An error code that looks like one, else null. Never a message.
 * @param {unknown} value
 * @returns {string | null}
 */
function codeIn(value) {
  return typeof value === "string" && /^[A-Z0-9_]{1,40}$/.test(value) ? value : null;
}

/**
 * The code of a failed fetch: undici puts it in `cause`.
 * @param {unknown} err
 * @returns {string}
 */
function reachCode(err) {
  const e = /** @type {{ code?: unknown, name?: unknown, cause?: { code?: unknown } } | null | undefined} */ (err);
  const timeout = e?.name === "TimeoutError" ? "TIMEOUT" : null;
  return codeIn(e?.cause?.code) ?? codeIn(e?.code) ?? timeout ?? "unknown";
}

/**
 * @param {unknown} text
 * @returns {Counts | null}
 */
function parseCounts(text) {
  try {
    const counts = JSON.parse(String(text))?.counts;
    if (Number.isFinite(counts?.failed) && Number.isFinite(counts?.clinics_failed)) return counts;
  } catch {
    // Not JSON: no usable report.
  }
  return null;
}

/** @returns {Promise<CliResult>} */
async function runCli() {
  const sentry = loadSentry();
  /** @param {string} message @param {"config" | "call"} stage */
  const capture = (message, stage) => {
    if (!sentry) return;
    sentry.captureException(new Error(message), { tags: { job: "audio-cleanup", stage } });
  };
  const finish = async (/** @type {number} */ code, /** @type {string[]} */ stderr, /** @type {string} */ stdout) => {
    if (sentry) await Promise.resolve(sentry.flush(SENTRY_FLUSH_MS)).catch(() => {});
    return { code, stderr, stdout };
  };
  /** @param {string} line */
  const failCall = (line) => {
    capture(line, "call");
    return finish(1, [line], "");
  };

  const base = baseUrl(process.env.MADA_APP_URL);
  const secret = (process.env.MADA_AUDIO_CLEANUP_SECRET ?? "").trim();
  if (!base || secret.length < MIN_SECRET_LENGTH) {
    capture(CONFIG_LINE, "config");
    return finish(2, [CONFIG_LINE], "");
  }

  /** @type {number} */
  let status;
  /** @type {string} */
  let text;
  try {
    const res = await fetch(`${base}/api/audio/cleanup`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: "manual",
    });
    status = res.status;
    text = await res.text();
  } catch (err) {
    return failCall(`audio-cleanup: could not reach the app (${reachCode(err)}).`);
  }
  if (status !== 200) return failCall(`audio-cleanup: the app answered ${status}.`);

  const counts = parseCounts(text);
  if (!counts) return failCall("audio-cleanup: the app answered 200 without a usable report.");
  // The app already reported its own failures, so no Sentry event here.
  const failed = counts.failed + counts.clinics_failed > 0;
  return finish(failed ? 1 : 0, [], `${text.replace(/\n+$/, "")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, stderr, stdout } = await runCli();
  for (const line of stderr) process.stderr.write(`${line}\n`);
  // Forced exit from the last write's callback: never wait for the event loop
  // to empty (a Sentry request or a socket may still be open).
  process.stdout.write(stdout, () => process.exit(code));
}
