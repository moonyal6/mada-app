/**
 * The name an owner types for a new therapist (#49), as it is stored. Pure:
 * no server-only import. The rule (#71): every invisible format character
 * (\p{Cf}, such as U+200F or U+202E) is removed first, then the name is
 * trimmed. It must not be empty and must hold no control character such as
 * a line break. There is no length cap. `storedName` in scripts/founder.mjs
 * holds the same rule; tests/staff-name-cases.ts runs the same cases
 * through both.
 */

/**
 * Removed before the trim, so a mark outside a space doesn't keep the space.
 * Global: `replace` only, never `.test()`.
 */
const FORMAT = /\p{Cf}/gu;
const CONTROL = /\p{Cc}/u;

/**
 * The name without format characters, trimmed. Null for a non-string, for a
 * name that leaves nothing, or for one with a control character.
 */
export function normalizeStaffName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const name = input.replace(FORMAT, "").trim();
  return name === "" || CONTROL.test(name) ? null : name;
}
