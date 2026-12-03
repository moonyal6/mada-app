import type { ClinicalSession } from "./types";

/**
 * Therapist attribution (#48). A session records who created it: the
 * signed-in account's id (`staff_id`, server-side only) and that account's
 * name, stamped once onto `therapistName` at creation and never patched.
 * Reports, the seal line, the printable handout and the patient page show
 * the stamped name. Sessions from before #48 that had no name were
 * backfilled by migration 0007.
 */

/** The name a session displays: the one stamped on it. */
export function therapistOf(
  session: Pick<ClinicalSession, "therapistName"> | null | undefined,
): string {
  return session?.therapistName ?? "";
}

const TITLE_WORD =
  /^(د|أ|دكتور|دكتورة|الدكتور|الدكتورة|أخصائي|أخصائية|dr|prof|mr|mrs|ms)$/i;
const DIACRITICS = /[ً-ْٰـ]/g;

/**
 * Sidebar avatar initials: first letter of the first and last name, skipping
 * titles ("د.") and the Arabic definite article on surnames, so
 * "د. سارة الزهراني" yields "سز".
 */
export function initialsOf(name: string): string {
  const words = name
    .replace(DIACRITICS, "")
    .replace(/[.,،]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !TITLE_WORD.test(w));
  if (!words.length) return "؟";
  const lead = (w: string) => {
    const bare = w.length > 3 && w.startsWith("ال") ? w.slice(2) : w;
    return bare.charAt(0).toUpperCase();
  };
  const first = lead(words[0]);
  return words.length > 1 ? first + lead(words[words.length - 1]) : first;
}
