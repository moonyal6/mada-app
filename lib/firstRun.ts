/** The first-run guide (#274): its shape, and the owner's per-device dismissal. */
export type FirstRunSteps = { profile: boolean; patient: boolean; session: boolean; therapist: boolean };
export type FirstRun = { clinicId: string; isOwner: boolean; steps: FirstRunSteps };

const MAX_AGE = 60 * 60 * 24 * 365;
export const guideCookie = (clinicId: string) => `mada_guide_off_${clinicId}`;

export function readGuideOff(clinicId: string): boolean {
  if (typeof document === "undefined") return false;
  return document.cookie.split("; ").includes(`${guideCookie(clinicId)}=1`);
}

export function writeGuideOff(clinicId: string): void {
  if (typeof document === "undefined") return;
  document.cookie = `${guideCookie(clinicId)}=1; path=/; max-age=${MAX_AGE}; SameSite=Lax`;
}
