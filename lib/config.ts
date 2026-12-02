/**
 * Identity strings. `therapist` is the fallback name — used for sessions
 * created before per-session attribution existed, and as the first entry of
 * the sidebar's name list. Live attribution lives on the session row (see
 * lib/therapist.ts). The clinic's name comes from `clinics` (#47); this
 * fallback goes with #48.
 */
export const CLINIC = {
  name: "عيادة العلاج الطبيعي",
  therapist: "د. عبدالرحمن التركي",
} as const;
