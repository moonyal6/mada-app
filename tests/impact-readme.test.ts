import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T12 of #275 (Calculate the impact numbers), part 275-0: static checks on
// README.md for the definitions of the four numbers, written before the README
// section. Red on main, until 275a merges: there is no "### Impact numbers"
// section.
//
// #276 (PR 276-0): the section also names the 403 `not_in_plan` answer and the
// `/impact` screen. Red on main until 276a merges, by design.

const README = readFileSync(path.join(fileURLToPath(new URL("..", import.meta.url)), "README.md"), "utf8");
const HEADING = "### Impact numbers";
const NEXT = "## How the core loop is built";

/** The text from the section heading to the next heading of level 1–3, white space collapsed, or "". */
function section(): string {
  const start = README.indexOf(`\n${HEADING}\n`);
  if (start === -1) return "";
  const rest = README.slice(start + HEADING.length + 2);
  const next = rest.search(/^#{1,3} /m);
  return (next === -1 ? rest : rest.slice(0, next)).replace(/\s+/g, " ").trim();
}

describe("README defines the impact numbers (#275)", () => {
  it("T12: has the section before the core loop, naming the route, the four numbers, the minimum, the period rules and the sign of pain change", () => {
    const body = section();
    expect(body, "the section exists and is not empty").not.toBe("");
    expect(README.indexOf(`\n${HEADING}\n`), `before ${NEXT}`).toBeLessThan(README.indexOf(`\n${NEXT}\n`));
    for (const needle of [
      "GET /api/impact",
      "sessionsDocumented",
      "handoutsUsed",
      "adherence",
      "painChange",
      "not_enough_data",
      "at least 5 patients",
      "Riyadh",
      "366",
      "negative number means less pain",
      "not_in_plan",
      // With its backticks, so that `GET /api/impact` does not satisfy it.
      "`/impact`",
    ]) {
      expect(body, `the section says ${needle}`).toContain(needle);
    }
  });
});
