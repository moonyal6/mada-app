import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T6 of #134 (new clinics start on a 30-day trial), written before the
// implementation, in a separate session, from the approved spec (v3). PR
// 134-0 ships it with no lib/trial.ts, so it is red on main by design, until
// 134a merges. No database and no server.
//
// What it does on main, where lib/trial.ts doesn't exist: the dynamic import
// of the module fails, so the first assertion that needs it rejects.
//
// The module is imported by a computed path, so `tsc` doesn't resolve it and
// typecheck stays green on main. The Arabic strings are copied from D8
// byte for byte, as literal characters.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE = path.join(ROOT, "lib", "trial.ts");

const DAY = 86_400_000;
/** E: 00:00 Riyadh on 2031-03-01, which is 2031-02-28T21:00:00Z. */
const E = Date.parse("2031-03-01T00:00:00+03:00");

type Trial = {
  trialDaysLeft: (end: Date, now: Date) => number;
  trialText: (n: number) => string;
  TRIAL_ENDED: string;
  TRIAL_OWNER: string;
};

async function load(): Promise<Trial> {
  return (await import(/* @vite-ignore */ MODULE)) as Trial;
}

/** [label, now as epoch ms, the count]. */
const CASES: [string, number, number][] = [
  ["E - 30 d", E - 30 * DAY, 30],
  ["E - 29 d - 1 ms", E - 29 * DAY - 1, 30],
  ["E - 29 d", E - 29 * DAY, 29],
  ["E - 1 ms", E - 1, 1],
  ["E", E, 0],
  ["E + 5 d", E + 5 * DAY, -5],
];

/** The counts for every case, by the module's function. */
const counts = (t: Trial) => Object.fromEntries(CASES.map(([label, now]) => [label, t.trialDaysLeft(new Date(E), new Date(now))]));
const WANTED = Object.fromEntries(CASES.map(([label, , n]) => [label, n]));

describe("the trial's days left and its copy (#134)", () => {
  it("T6: trialDaysLeft counts Riyadh calendar dates (30 on day 1, 1 on day 30, 0 from the end instant) whatever the process time zone, and trialText and its two constants are the exact Arabic strings", async () => {
    // Done-when 3.
    const t = await load();

    expect(counts(t), "trialDaysLeft(E, now) with the process's own time zone").toEqual(WANTED);

    const original = process.env.TZ;
    const offsets: Record<string, number> = {};
    try {
      for (const tz of ["UTC", "America/New_York", "Pacific/Kiritimati"]) {
        process.env.TZ = tz;
        offsets[tz] = new Date(E).getTimezoneOffset();
        expect(counts(t), `trialDaysLeft(E, now) with process.env.TZ = ${tz}`).toEqual(WANTED);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
    // The switch took effect: the offsets differ between the extremes.
    expect(offsets.UTC !== offsets["Pacific/Kiritimati"], `getTimezoneOffset at E by zone: ${JSON.stringify(offsets)}`).toBe(true);

    expect(
      {
        "trialText(30)": t.trialText(30),
        "trialText(1)": t.trialText(1),
        "trialText(0)": t.trialText(0),
        "trialText(-5)": t.trialText(-5),
        TRIAL_ENDED: t.TRIAL_ENDED,
        TRIAL_OWNER: t.TRIAL_OWNER,
      },
      "the copy",
    ).toEqual({
      "trialText(30)": "العيادة في الفترة التجريبية. الأيام المتبقية: ٣٠.",
      "trialText(1)": "العيادة في الفترة التجريبية. الأيام المتبقية: ١.",
      "trialText(0)": "انتهت الفترة التجريبية للعيادة.",
      "trialText(-5)": "انتهت الفترة التجريبية للعيادة.",
      TRIAL_ENDED: "انتهت الفترة التجريبية للعيادة.",
      TRIAL_OWNER: "للاشتراك في خطة مدفوعة تواصل مع فريق مدى.",
    });
  });
});
