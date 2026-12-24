import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T25 of #265 (part 265c): static checks on README.md for the scheduled audio
// cleanup, written before the README section. Red on main: there is no
// "### Scheduled audio cleanup" section, no **Backups.** paragraph and no
// env-table rows for the two variables. Whether the backup statement is true
// is a manual check. Lines owned by #266 are not constrained here.

const README = readFileSync(path.join(fileURLToPath(new URL("..", import.meta.url)), "README.md"), "utf8");
const HEADING = "### Scheduled audio cleanup";

/** The text from the section heading to the next heading of level 1–3, or "". */
function section(): string {
  const start = README.indexOf(`\n${HEADING}\n`);
  if (start === -1) return "";
  const rest = README.slice(start + HEADING.length + 2);
  const next = rest.search(/^#{1,3} /m);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("README documents the scheduled audio cleanup (#265)", () => {
  it("T25: has the section with the script, route, variable names, schedule and Sentry tag, a Backups paragraph, and both env-table rows", () => {
    const body = section();
    expect(body, "the section exists and is not empty").not.toBe("");
    for (const needle of [
      "scripts/audio-cleanup.mjs",
      "POST /api/audio/cleanup",
      "MADA_AUDIO_CLEANUP_SECRET",
      "MADA_APP_URL",
      "35 * * * *",
      "job: audio-cleanup",
    ]) {
      expect(body, `the section names ${needle}`).toContain(needle);
    }
    expect(/^\*\*Backups\.\*\*/m.test(body), "a paragraph starting **Backups.**").toBe(true);
    for (const name of ["MADA_AUDIO_CLEANUP_SECRET", "MADA_APP_URL"]) {
      expect(new RegExp(`^\\| \`${name}\` \\|`, "m").test(README), `the env table has a row for ${name}`).toBe(true);
    }
  });
});
