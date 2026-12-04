import { describe, expect, it } from "vitest";
import { normalizeStaffName } from "@/lib/staffInput";
import { CONTROL, FORMAT_ONLY, KEPT, STRIPPED, points } from "./staff-name-cases";

// T1 and T2 of #71 (strip invisible format characters from staff names),
// written before the implementation, from the approved spec v2. No database.
//
// What each does on main, where normalizeStaffName only trims and refuses
// \p{Cc}:
//  - T1 is red: S1 comes back with U+202E still inside, and E1 comes back as
//    "\u200F\u202E" (trim removes only the U+FEFF) instead of null.
//  - T2 is green: the controls behave the same before and after the change.
//
// A name is compared by its code points, so a failure names the one that
// differs. null stays null.

/** What normalizeStaffName gave, as code points, or null. */
const given = (input: unknown) => {
  const name = normalizeStaffName(input);
  return name === null ? null : points(name);
};

describe("normalizeStaffName strips invisible format characters (#71)", () => {
  it("T1: removes every \\p{Cf} character before trimming, and refuses a name made only of them", () => {
    const actual: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const c of STRIPPED) {
      actual[`${c.label} (${c.why})`] = given(c.typed);
      expected[`${c.label} (${c.why})`] = points(c.stored);
    }
    for (const c of FORMAT_ONLY) {
      actual[`${c.label} (${c.why})`] = given(c.typed);
      expected[`${c.label} (${c.why})`] = null;
    }
    expect(actual, "normalizeStaffName on the S and E rows, as code points").toEqual(expected);
  });

  it("T2: keeps marks, tatweel and an inner NBSP, trims Cc at the ends, and still refuses a control character inside and a non-string", () => {
    const actual: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const c of KEPT) {
      actual[`${c.label} (${c.why})`] = given(c.typed);
      expected[`${c.label} (${c.why})`] = points(c.stored);
    }
    for (const c of CONTROL) {
      actual[`${c.label} (${c.why})`] = given(c.typed);
      expected[`${c.label} (${c.why})`] = null;
    }
    for (const [label, input] of [
      ["5", 5],
      ["null", null],
      ["undefined", undefined],
    ] as const) {
      actual[`the non-string ${label}`] = given(input);
      expected[`the non-string ${label}`] = null;
    }
    expect(actual, "normalizeStaffName on the K and C rows and on non-strings, as code points").toEqual(expected);
  });
});
