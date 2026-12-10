"use client";

import { createContext, useContext } from "react";

/**
 * Whether the signed-in account owns the clinic, as the clinic layout read it
 * on the last full page load (#113). Only for showing owner-only links: the
 * pages and API routes they lead to check the role again on every request.
 */
export const OwnerContext = createContext(false);

export function useIsOwner(): boolean {
  return useContext(OwnerContext);
}
