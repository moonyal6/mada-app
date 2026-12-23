// Money amounts (#26): the storage contract.
//
// Stored as numeric(12,2): scale 2 (halalas; amounts are labelled ر.س),
// from 0 to 9,999,999,999.99 inclusive. 12 digits is at most 15 significant
// digits, so every stored value has exactly one nearest JS number, whose
// shortest form is that same value: reading a stored amount loses nothing.

/** A numeric column as pg returns it (a string such as "150.50"), as a number. */
export function amountFromDb(v: unknown): number {
  return Number(v);
}
