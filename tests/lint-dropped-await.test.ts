import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

// T1-T7 of #34 (CI check for dropped awaits on database calls), written
// before the implementation, in a separate session, from the approved spec
// (v1 plus the approval amendments). PR 34-0 ships them with no config
// change, so T1-T5 are red on main by design, until 34a merges. T6 and T7
// are negative cases and green on main, trivially: the typed rules aren't
// configured there at all, so nothing can misfire and nothing is in scope.
//
// What each red one does on main:
//  - T1-T4: the mutated text lints with no @typescript-eslint/no-floating-
//    promises or no-misused-promises message, because neither rule is on.
//  - T5: every file under app/ and lib/server/ lacks both rules and has no
//    `projectService`.
//
// The tests lint real files with in-memory mutations through the repo's own
// eslint.config.mjs (`ESLint#lintText` with the real `filePath`), so nothing
// is written to disk. Each mutation's `from` text must occur exactly once,
// so a refactor can't make a test pass vacuously, and the expected line is
// worked out from the text. Every hit must be severity 2: a warning would
// not fail CI. The first typed lint builds a TypeScript program, hence the
// 120 s timeouts.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TIMEOUT = 120_000;

const FLOATING = "@typescript-eslint/no-floating-promises";
const MISUSED = "@typescript-eslint/no-misused-promises";

const HANDOUT_LOG = "app/api/handout/[token]/log/route.ts";
// #262 (PR 262-0): was app/api/appointments/[id]/route.ts, deleted by 262a.
const CONSENT = "app/api/sessions/[id]/consent/route.ts";
const QUEUE = "lib/server/transcribe/queue.ts";
const CLINIC_LAYOUT = "app/(clinic)/layout.tsx";
const OUT_OF_SCOPE = "components/session/SessionWizard.tsx";

const eslint = new ESLint({ cwd: ROOT });

type Mutated = { messages: ESLint.LintResult["messages"]; line: number };

/** Replace the one occurrence of `from` in `rel` and lint the text in memory. */
async function mutate(rel: string, from: string, to: string): Promise<Mutated> {
  const abs = path.join(ROOT, rel);
  const original = readFileSync(abs, "utf8");
  const count = original.split(from).length - 1;
  expect(count, `${rel}: occurrences of ${JSON.stringify(from)}`).toBe(1);
  const index = original.indexOf(from);
  const text = original.slice(0, index) + to + original.slice(index + from.length);
  const line = original.slice(0, index).split("\n").length;
  const [result] = await eslint.lintText(text, { filePath: abs });
  return { messages: result.messages, line };
}

/** `[line, severity]` of every message from `ruleId`. */
function hitsOf(messages: Mutated["messages"], ruleId: string): [number, number][] {
  return messages.filter((m) => m.ruleId === ruleId).map((m) => [m.line, m.severity]);
}

type RuleEntry = unknown[] | undefined;
type FileConfig = {
  rules?: Record<string, RuleEntry>;
  languageOptions?: { parserOptions?: { projectService?: unknown } };
};

async function configFor(rel: string): Promise<FileConfig | undefined> {
  return (await eslint.calculateConfigForFile(path.join(ROOT, rel))) as FileConfig | undefined;
}

/** Every `.ts`/`.tsx` file under `dir`, repo-relative with forward slashes. */
function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => `${dir}/${f.split(path.sep).join("/")}`)
    .sort();
}

describe("#34 dropped awaits fail lint", () => {
  it(
    "T1: a dropped await on h.setAdherence( in the handout log route is one no-floating-promises error on that line",
    async () => {
      const { messages, line } = await mutate(HANDOUT_LOG, "await h.setAdherence(", "h.setAdherence(");
      expect(hitsOf(messages, FLOATING)).toEqual([[line, 2]]);
    },
    TIMEOUT,
  );

  it(
    "T2: a dropped await behind ! on getSession is a no-misused-promises error on that line",
    async () => {
      const { messages, line } = await mutate(
        CONSENT,
        "if (!(await getSession(clinicId, id)))",
        "if (!getSession(clinicId, id))",
      );
      expect(hitsOf(messages, MISUSED)).toContainEqual([line, 2]);
    },
    TIMEOUT,
  );

  it(
    "T3: a dropped await on setSegmentStatus in lib/server/transcribe/queue.ts is a no-floating-promises error on that line",
    async () => {
      const call = 'setSegmentStatus(job.clinicId, job.recordingId, job.seq, "failed", { error: message });';
      const { messages, line } = await mutate(QUEUE, `await ${call}`, call);
      expect(hitsOf(messages, FLOATING)).toContainEqual([line, 2]);
    },
    TIMEOUT,
  );

  it(
    "T4: a conditional dropped write (pain > 0 && h.setPainLog(...)) is a no-floating-promises error",
    async () => {
      const { messages, line } = await mutate(
        HANDOUT_LOG,
        "await h.setPainLog(day, pain);",
        "pain > 0 && h.setPainLog(day, pain);",
      );
      expect(hitsOf(messages, FLOATING)).toContainEqual([line, 2]);
    },
    TIMEOUT,
  );

  it(
    "T5: every .ts/.tsx file under app/ and lib/server/ has both rules at error and projectService on",
    async () => {
      const files = [...sourceFiles("app"), ...sourceFiles("lib/server")];
      expect(files.length).toBeGreaterThan(0);
      expect(files.some((f) => f.endsWith(".tsx"))).toBe(true);

      const failures: string[] = [];
      for (const rel of files) {
        const config = await configFor(rel);
        if (!config) {
          failures.push(`${rel}: ignored (no config)`);
          continue;
        }
        const problems: string[] = [];
        if (config.rules?.[FLOATING]?.[0] !== 2) problems.push(`${FLOATING} not at 2`);
        if (config.rules?.[MISUSED]?.[0] !== 2) problems.push(`${MISUSED} not at 2`);
        if (!config.languageOptions?.parserOptions?.projectService) problems.push("no projectService");
        if (problems.length > 0) failures.push(`${rel}: ${problems.join(", ")}`);
      }
      expect(failures).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "T6: the unmodified route, queue and clinic layout get no message from either rule",
    async () => {
      for (const rel of [HANDOUT_LOG, CONSENT, QUEUE, CLINIC_LAYOUT]) {
        const abs = path.join(ROOT, rel);
        const [result] = await eslint.lintText(readFileSync(abs, "utf8"), { filePath: abs });
        // A fatal parse error would yield no rule messages at all.
        expect(result.messages.filter((m) => m.fatal), rel).toEqual([]);
        const hits = result.messages
          .filter((m) => m.ruleId === FLOATING || m.ruleId === MISUSED)
          .map((m) => `${m.line}:${m.column} ${m.ruleId}`);
        expect(hits, rel).toEqual([]);
      }
    },
    TIMEOUT,
  );

  it(
    "T7: components/ stays out of scope: neither rule active and no projectService",
    async () => {
      const config = await configFor(OUT_OF_SCOPE);
      expect(config).toBeDefined();
      const severity = (ruleId: string) => config?.rules?.[ruleId]?.[0] ?? 0;
      expect(severity(FLOATING)).toBe(0);
      expect(severity(MISUSED)).toBe(0);
      expect(config?.languageOptions?.parserOptions?.projectService).toBeFalsy();
    },
    TIMEOUT,
  );
});
