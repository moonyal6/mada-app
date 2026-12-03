/**
 * The name an owner types for a new therapist (#49), as it is stored. Pure:
 * no server-only import. The founder script's rule: trimmed, not empty, no
 * control character such as a line break, no length cap.
 */

const CONTROL = /\p{Cc}/u;

/** The trimmed name, or null for a non-string, an empty name or one with a control character. */
export function normalizeStaffName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const name = input.trim();
  return name === "" || CONTROL.test(name) ? null : name;
}
