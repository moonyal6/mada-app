/**
 * What an owner types for the clinic's profile (#267), as it is stored. Pure:
 * no server-only import. A name and an address follow the staff name's rule
 * (format characters removed, trimmed, not empty, no control character) with
 * a cap counted in code points, as Postgres's char_length counts. A phone
 * follows the sign-in rule: `+`, country code and number.
 */
import { normalizeIdentifier } from "@/lib/signInInput";
import { normalizeStaffName } from "@/lib/staffInput";

export const CLINIC_NAME_MAX = 100;
export const CLINIC_ADDRESS_MAX = 300;

function capped(input: unknown, max: number): string | null {
  const value = normalizeStaffName(input);
  return value === null || [...value].length > max ? null : value;
}

export function normalizeClinicName(input: unknown): string | null {
  return capped(input, CLINIC_NAME_MAX);
}

export function normalizeClinicAddress(input: unknown): string | null {
  return capped(input, CLINIC_ADDRESS_MAX);
}

/** The phone in international form, or null for an email or anything else. */
export function normalizeClinicPhone(input: unknown): string | null {
  const identifier = normalizeIdentifier(input);
  return identifier?.kind === "phone" ? identifier.value : null;
}
