// The one table of staff-name cases for #71 (strip invisible format
// characters, \p{Cf}, from staff names). Every case here is run through
// `normalizeStaffName` (tests/staff-name.test.ts, T1 and T2), through
// POST /api/staff (tests/pg-staff-admin.test.ts, O11 and O12) and through
// scripts/founder.mjs (tests/pg-founder.test.ts, F16 to F18), so the two
// copies of the rule are checked against the same cases.
//
// Escapes rule: every \p{Cf} character, every \p{Cc} character other than
// tab and newline, and U+00A0 is written as a \uXXXX escape, never as the
// character itself. Arabic letters and marks stay literal. The strings are
// copied from the approved spec v2 exactly as written there.
//
// Every assertion on a name compares `points(actual)` with
// `points(expected)`, so a failure shows which code point differs.

/** A name typed, and the name stored for it. */
export type StoredCase = { label: string; typed: string; stored: string; why: string };

/** A name that must be refused. */
export type RefusedCase = { label: string; typed: string; why: string };

/** Typed with \p{Cf} characters: stored without them. Red on main, which stores them. */
export const STRIPPED: StoredCase[] = [
  { label: "S1", typed: "د. سا\u202Eرة", stored: "د. سارة", why: "U+202E inside the name" },
  { label: "S2", typed: "\u200F د. سعد \u200F", stored: "د. سعد", why: "U+200F at both ends, outside the spaces" },
  { label: "S3", typed: "د.\uFEFF سعد", stored: "د. سعد", why: "U+FEFF inside (JS trim() already removes it at the ends)" },
  {
    label: "S4",
    typed: "\u202Bد. ريم\u202C \u200Eالعتيبي",
    stored: "د. ريم العتيبي",
    why: "U+202B, U+202C and U+200E, as WhatsApp leaves them",
  },
  { label: "S5", typed: "د. نو\u00ADرة\u2064", stored: "د. نورة", why: "two Cf characters outside the sign-in list of 17" },
  { label: "S6", typed: "د. م\u200Cنى\u200D", stored: "د. منى", why: "ZWNJ and ZWJ: the consequence D3 states" },
  { label: "S7", typed: "\u061Cد. هدى", stored: "د. هدى", why: "U+061C at the start" },
];

/** Controls: stored as today. Green on main. */
export const KEPT: StoredCase[] = [
  { label: "K1", typed: "د. مُنى الـحربي", stored: "د. مُنى الـحربي", why: "damma (Mn) and tatweel (Lm) are kept" },
  { label: "K2", typed: "د.\u00A0سعد", stored: "د.\u00A0سعد", why: "NBSP (Zs) inside the name is kept" },
  { label: "K3", typed: "\tد. سعد\n", stored: "د. سعد", why: "Cc at the ends is trimmed, as today" },
];

/** Nothing but \p{Cf} characters (and a space): refused. Red on main, which accepts both. */
export const FORMAT_ONLY: RefusedCase[] = [
  { label: "E1", typed: "\u200F\u202E\uFEFF", why: "U+200F, U+202E and U+FEFF only" },
  { label: "E2", typed: "\u200F \u200E", why: "U+200F, a space and U+200E" },
];

/** A control character inside the name: refused. Green on main. */
export const CONTROL: RefusedCase[] = [
  { label: "C1", typed: "د. س\u200F\u0001ع", why: "U+0001 next to U+200F" },
  { label: "C2", typed: "د. س\u0007ع", why: "U+0007 inside" },
  { label: "C3", typed: "د. س\nع", why: "a line break inside" },
];

/** A string's code points, as "U+062F": uppercase hex, at least four digits. */
export function points(s: string): string[] {
  return [...s].map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`);
}
