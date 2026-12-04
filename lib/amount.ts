// Money amounts (#26): one contract, checked in one place.
//
// Stored as numeric(12,2): scale 2 (halalas; the UI labels amounts ر.س),
// from 0 to 9,999,999,999.99 inclusive. 12 digits is at most 15 significant
// digits, so every stored value has exactly one nearest JS number, whose
// shortest form is that same value: the API returns numbers and loses nothing.
//
// The API takes an amount as a JSON number. It is valid exactly when it is a
// finite number, 0 <= n <= AMOUNT_MAX, and String(n) has at most two decimals
// (no exponent). String() is the shortest form that reads back to the same
// number (ECMAScript Number::toString), so the answer is the same on every
// Node version. 0.07, 1.15 and 4.35 pass; 0.1 + 0.2, 150.505 and 1e-7 don't.
// A literal that parses to a valid number (150.50, 1e2, -0) passes as that
// number. A string such as "300" is refused.
//
// An invalid amount is refused, never rounded or zeroed: rounding a typed
// money amount changes what is charged. A missing amount or null is refused
// too. The route answers 400 invalid_amount.

/** Digits after the decimal point: halalas. */
export const AMOUNT_SCALE = 2;

/** The largest amount numeric(12,2) holds. */
export const AMOUNT_MAX = 9999999999.99;

/** At most AMOUNT_SCALE decimals, no sign, no exponent. */
const DECIMAL = /^\d+(\.\d{1,2})?$/;

/** The amount when `input` meets the contract above, otherwise null. */
export function parseAmount(input: unknown): number | null {
  if (typeof input !== "number" || !Number.isFinite(input)) return null;
  // A backstop: the regex already refuses every negative but -0.
  if (input < 0 || input > AMOUNT_MAX) return null;
  if (!DECIMAL.test(String(input))) return null;
  return input;
}

/** A numeric column as pg returns it (a string such as "150.50"), as a number. */
export function amountFromDb(v: unknown): number {
  return Number(v);
}
