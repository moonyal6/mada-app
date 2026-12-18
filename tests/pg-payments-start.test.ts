import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SERVER_START_MS, makeDataDir, startServer } from "./pg/harness.mjs";

// T15 and T16 of #135 (payment provider interface and a fake provider),
// written before the implementation, in a separate session, from the approved
// spec (v2). They start the production server (`next start`, so they need a
// build) with no database: DATABASE_URL is removed, and no request but the
// harness's own probe of /favicon.ico is made.
//
//  - T15 is red on main by design, until 135a merges: main ignores
//    MADA_PAYMENTS, so every one of its servers comes up, and the test wants
//    each to exit with the refusal line in its log.
//  - T16 is green on main and after: the controls that must still start.
//
// `""` is passed explicitly where a variable is empty, because an empty string
// in the process env beats an env file. At most three `next start` processes
// run at a time across both tests (a pool of three; the two tests run one
// after the other), so a small CI runner isn't overloaded.

const POOL = 3;
const TIMEOUT = SERVER_START_MS * 3 + 60_000;

type Attempt = { up: true; ms: number; favicon: number } | { up: false; ms: number; message: string };

/** Starts a server with these two variables, and stops it again if it came up. */
async function attempt(payments: string, environment: string): Promise<Attempt> {
  const dataDir = makeDataDir();
  const began = Date.now();
  try {
    let server;
    try {
      server = await startServer({
        dataDir,
        env: { DATABASE_URL: undefined, MADA_PAYMENTS: payments, RAILWAY_ENVIRONMENT_NAME: environment },
      });
    } catch (e) {
      return { up: false, ms: Date.now() - began, message: e instanceof Error ? e.message : String(e) };
    }
    try {
      const res = await fetch(`${server.base}/favicon.ico`, { signal: AbortSignal.timeout(10_000) });
      return { up: true, ms: Date.now() - began, favicon: res.status };
    } finally {
      await server.stop();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/** Runs `fn` over `items`, at most `limit` at a time; results in the order of `items`. */
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) results[i] = await fn(items[i]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const FAKE_REFUSED = (environment: string) =>
  `payment provider "fake" refused: RAILWAY_ENVIRONMENT_NAME is "${environment}" (allowed: empty or "staging")`;
const UNKNOWN_REFUSED = 'payment provider refused: MADA_PAYMENTS names no known provider (known: fake)';

describe("the server refuses a payment provider it must not run (#135)", () => {
  it(
    "T15: next start exits with the refusal line, before SERVER_START_MS, for the fake outside local and staging and for an unknown provider",
    async () => {
      // [MADA_PAYMENTS, RAILWAY_ENVIRONMENT_NAME, the line the log must hold, a value the log must not hold].
      const cases: [string, string, string, string | null][] = [
        ["fake", "production", FAKE_REFUSED("production"), null],
        [" Fake ", " Production ", FAKE_REFUSED("production"), null],
        ["fake", "prod", FAKE_REFUSED("prod"), null],
        ["moyasar", "", UNKNOWN_REFUSED, "moyasar"],
        ["moyasar", "production", UNKNOWN_REFUSED, "moyasar"],
      ];
      const results = await pool(cases, POOL, ([payments, environment]) => attempt(payments, environment));
      cases.forEach(([payments, environment, line, secret], i) => {
        const label = `MADA_PAYMENTS=${JSON.stringify(payments)} RAILWAY_ENVIRONMENT_NAME=${JSON.stringify(environment)}`;
        const r = results[i];
        if (r.up) expect.fail(`${label}: the server came up (favicon ${r.favicon}) and must not`);
        expect(r.message, `${label}: the error`).toContain("did not come up");
        expect(r.message, `${label}: the log`).toContain(line);
        expect(r.ms, `${label}: milliseconds to the exit`).toBeLessThan(SERVER_START_MS);
        if (secret !== null) expect(r.message, `${label}: the log names the value`).not.toContain(secret);
      });
    },
    TIMEOUT,
  );

  it(
    "T16: next start still comes up and serves /favicon.ico for the fake under an empty or staging name, and for no provider under production",
    async () => {
      const cases: [string, string][] = [
        ["fake", ""],
        ["fake", "staging"],
        ["fake", " Staging "],
        ["", "production"],
      ];
      const results = await pool(cases, POOL, ([payments, environment]) => attempt(payments, environment));
      cases.forEach(([payments, environment], i) => {
        const label = `MADA_PAYMENTS=${JSON.stringify(payments)} RAILWAY_ENVIRONMENT_NAME=${JSON.stringify(environment)}`;
        const r = results[i];
        if (!r.up) expect.fail(`${label}: the server did not come up.\n${r.message}`);
        expect(r.favicon, `${label}: GET /favicon.ico`).toBe(200);
      });
    },
    TIMEOUT,
  );
});
