import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

// T21–T24 of #265 (the audio cleanup caller, part 265c), written before the
// script, in a separate session, from the approved spec (v3, D14). PR 265c-0
// ships them with no script, so every one is red on main by design, until
// 265c merges.
//
// What each does on main, where scripts/audio-cleanup.mjs doesn't exist: the
// child exits 1 with "Cannot find module" on stderr, so
//  - T21: exit 1 not 2, stderr is not the pinned line, no config event.
//  - T22: exit 1 not 0, stdout is empty, the stub saw no request.
//  - T23: exit 1 is right but stdout is empty, not the body.
//  - T24: exit 1 is right, but stderr is not the pinned line and there is
//    no Sentry event (and the stub saw no request).
// The self-check of the leak search is green on main.
//
// The child gets only PATH plus the variables a test sets, in a new empty
// directory, never through a shell. The app is a local stub that records
// method, path, Authorization and body length; Sentry is a stand-in ingest
// copied from pg-subscription-job.test.ts. Nothing is shared.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT_PATH = path.join(ROOT, "scripts", "audio-cleanup.mjs");

const SECRET = "s3cret-" + "a1b2c3d4e5f6a7b8c9d0".repeat(2); // 47 chars
const SHORT_SECRET = "k".repeat(31);
const CONFIG_LINE = "audio-cleanup: MADA_APP_URL or MADA_AUDIO_CLEANUP_SECRET is missing or not usable.\n";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

type Cli = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

/** Spawns `node scripts/audio-cleanup.mjs`, no shell, empty cwd, PATH plus `env` only. Killed by PID after 30 s. */
function runCli(env: Record<string, string>): Promise<Cli> {
  const cwd = mkdtempSync(path.join(tmpdir(), "mada-audio-cleanup-"));
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "", ...env };
  return new Promise<Cli>((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT_PATH], { cwd, env: childEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 30_000);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  }).finally(() => rmSync(cwd, { recursive: true, force: true }));
}

type SentryEvent = {
  tags?: Record<string, string>;
  exception?: { values?: { type?: string; value?: string }[] };
};

/** A stand-in for Sentry's ingest: every envelope body as text, every event item parsed. */
async function startIngest() {
  const bodies: string[] = [];
  const events: SentryEvent[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
      const text = body.toString("utf8");
      bodies.push(text);
      const lines = text.split("\n");
      for (let i = 1; i < lines.length - 1; i++) {
        let header: { type?: string };
        try {
          header = JSON.parse(lines[i]) as { type?: string };
        } catch {
          continue;
        }
        if (header.type === "event") events.push(JSON.parse(lines[i + 1]) as SentryEvent);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  cleanups.push(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { dsn: `http://public@127.0.0.1:${port}/1`, bodies, events };
}

type Seen = { method: string | undefined; path: string | undefined; authorization: string | undefined; bodyLength: number };

/** A stub app answering every request with `status` and `body`; records what it saw. */
async function startApp(status: number, body: string) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let length = 0;
    req.on("data", (c: Buffer) => (length += c.length));
    req.on("end", () => {
      seen.push({ method: req.method, path: req.url, authorization: req.headers.authorization, bodyLength: length });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  cleanups.push(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, port, seen };
}

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

/** Which needles occur in any of the texts. */
function leaks(texts: string[], needles: string[]): string[] {
  return needles.filter((n) => texts.some((t) => t.includes(n)));
}

const okBody = (counts: Record<string, number>) => JSON.stringify({ ok: true, counts });
const ZERO = { done: 3, kept: 2, failed: 0, clinics_failed: 0 };

describe("the audio cleanup caller (#265)", () => {
  it("self-check: the leak search finds a planted secret and URL", () => {
    expect(leaks(["line " + SECRET + " end"], [SECRET, "http://x"])).toEqual([SECRET]);
    expect(leaks(["see http://x/y"], [SECRET, "http://x"])).toEqual(["http://x"]);
    expect(leaks(["clean"], [SECRET, "http://x"])).toEqual([]);
  });

  it("T21: a missing URL, a missing secret, a 31-char secret and an ftp URL each exit 2 with the one stderr line, send nothing and report a config event", async () => {
    const app = await startApp(200, okBody(ZERO));
    const cases: { name: string; env: Record<string, string>; secrets: string[] }[] = [
      { name: "missing URL", env: { MADA_AUDIO_CLEANUP_SECRET: SECRET }, secrets: [SECRET] },
      { name: "missing secret", env: { MADA_APP_URL: app.base }, secrets: [] },
      { name: "31-char secret", env: { MADA_APP_URL: app.base, MADA_AUDIO_CLEANUP_SECRET: SHORT_SECRET }, secrets: [SHORT_SECRET] },
      { name: "ftp URL", env: { MADA_APP_URL: `ftp://127.0.0.1:${app.port}`, MADA_AUDIO_CLEANUP_SECRET: SECRET }, secrets: [SECRET] },
    ];
    for (const c of cases) {
      const ingest = await startIngest();
      const ran = await runCli({ ...c.env, SENTRY_DSN: ingest.dsn });
      expect(ran.timedOut, `${c.name}: not killed`).toBe(false);
      expect({ code: ran.code, stdout: ran.stdout, stderr: ran.stderr }, `${c.name}: exit, stdout, stderr`).toEqual({
        code: 2,
        stdout: "",
        stderr: CONFIG_LINE,
      });
      expect(app.seen, `${c.name}: the app got no request`).toEqual([]);
      expect(ingest.events.length, `${c.name}: one Sentry event`).toBe(1);
      expect(ingest.events[0].tags?.stage, `${c.name}: stage config`).toBe("config");
      const urls = [app.base, `127.0.0.1:${app.port}`];
      expect(leaks([ran.stdout, ran.stderr, ...ingest.bodies], [...c.secrets, ...urls]), `${c.name}: no secret or URL leaked`).toEqual([]);
    }
    // Without SENTRY_DSN the same failure is still exit 2 with the line.
    const bare = await runCli({ MADA_APP_URL: app.base });
    expect({ code: bare.code, stdout: bare.stdout, stderr: bare.stderr }, "no DSN: exit, stdout, stderr").toEqual({ code: 2, stdout: "", stderr: CONFIG_LINE });
  }, 120_000);

  it("T22: a 200 with no failures exits 0, prints the body as one line, and sends one bearer POST with no body, also for a trailing-slash URL", async () => {
    const body = okBody(ZERO);
    for (const slash of ["", "/"]) {
      const app = await startApp(200, body);
      const ingest = await startIngest();
      const ran = await runCli({
        MADA_APP_URL: app.base + slash,
        MADA_AUDIO_CLEANUP_SECRET: `  ${SECRET}  `,
        SENTRY_DSN: ingest.dsn,
      });
      expect(ran.timedOut, `slash "${slash}": not killed`).toBe(false);
      expect({ code: ran.code, stdout: ran.stdout, stderr: ran.stderr }, `slash "${slash}": exit, stdout, stderr`).toEqual({
        code: 0,
        stdout: body + "\n",
        stderr: "",
      });
      expect(app.seen, `slash "${slash}": one request`).toEqual([
        { method: "POST", path: "/api/audio/cleanup", authorization: `Bearer ${SECRET}`, bodyLength: 0 },
      ]);
      expect(ingest.events, `slash "${slash}": no Sentry event`).toEqual([]);
      expect(leaks([ran.stdout, ran.stderr, ...ingest.bodies], [SECRET]), `slash "${slash}": no secret leaked`).toEqual([]);
    }
  }, 60_000);

  it("T23: a 200 with failed:1, then one with clinics_failed:1, each exit 1 with the body on stdout and no Sentry event", async () => {
    const bodies = [okBody({ done: 1, kept: 0, failed: 1, clinics_failed: 0 }), okBody({ done: 1, kept: 0, failed: 0, clinics_failed: 1 })];
    for (const body of bodies) {
      const app = await startApp(200, body);
      const ingest = await startIngest();
      const ran = await runCli({ MADA_APP_URL: app.base, MADA_AUDIO_CLEANUP_SECRET: SECRET, SENTRY_DSN: ingest.dsn });
      expect(ran.timedOut, `${body}: not killed`).toBe(false);
      expect({ code: ran.code, stdout: ran.stdout }, `${body}: exit and stdout`).toEqual({ code: 1, stdout: body + "\n" });
      expect(app.seen.length, `${body}: one request`).toBe(1);
      expect(ingest.events, `${body}: no Sentry event`).toEqual([]);
      expect(leaks([ran.stdout, ran.stderr, ...ingest.bodies], [SECRET, app.base]), `${body}: nothing leaked`).toEqual([]);
    }
  }, 60_000);

  it("T24: a 401, a 500 and a closed port each exit 1 with empty stdout, the pinned stderr line and one call event", async () => {
    const dead = await closedPort();
    const cases: { name: string; base: () => Promise<string>; line: string }[] = [
      { name: "401", base: async () => (await startApp(401, '{"error":"unauthorized"}')).base, line: "audio-cleanup: the app answered 401.\n" },
      { name: "500", base: async () => (await startApp(500, '{"error":"cleanup_failed"}')).base, line: "audio-cleanup: the app answered 500.\n" },
      { name: "closed port", base: async () => `http://127.0.0.1:${dead}`, line: "audio-cleanup: could not reach the app (ECONNREFUSED).\n" },
    ];
    for (const c of cases) {
      const base = await c.base();
      const ingest = await startIngest();
      const ran = await runCli({ MADA_APP_URL: base, MADA_AUDIO_CLEANUP_SECRET: SECRET, SENTRY_DSN: ingest.dsn });
      expect(ran.timedOut, `${c.name}: not killed`).toBe(false);
      expect({ code: ran.code, stdout: ran.stdout, stderr: ran.stderr }, `${c.name}: exit, stdout, stderr`).toEqual({
        code: 1,
        stdout: "",
        stderr: c.line,
      });
      expect(ingest.events.length, `${c.name}: one Sentry event`).toBe(1);
      expect(ingest.events[0].tags, `${c.name}: tags`).toMatchObject({ job: "audio-cleanup", stage: "call" });
      expect(JSON.stringify(ingest.events[0]), `${c.name}: event carries the fixed text`).toContain(c.line.trimEnd());
      expect(leaks([ran.stdout, ran.stderr, ...ingest.bodies], [SECRET, base, `127.0.0.1:${new URL(base).port}`]), `${c.name}: nothing leaked`).toEqual([]);
    }
  }, 60_000);
});
