/**
 * What a person types to sign up (#271), brought to the form the database
 * stores. Pure: no server-only import, so the sign-up screens can use the
 * same rules. The clinic name is `normalizeClinicName` and the code
 * `normalizeCode`.
 */
import { normalizeIdentifier } from "@/lib/signInInput";
import { normalizeStaffName } from "@/lib/staffInput";

/** Counted in code points, as Postgres's char_length counts. */
export const OWNER_NAME_MAX = 100;

/** The email, lower-cased, or null for a phone or anything else. */
export function normalizeSignUpEmail(input: unknown): string | null {
  const identifier = normalizeIdentifier(input);
  return identifier?.kind === "email" ? identifier.value : null;
}

/** The staff name's rule, with a cap: the route it comes from is public. */
export function normalizeOwnerName(input: unknown): string | null {
  const name = normalizeStaffName(input);
  return name === null || [...name].length > OWNER_NAME_MAX ? null : name;
}
