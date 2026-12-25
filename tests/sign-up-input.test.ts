import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T1 of #271 (Clinic sign-up), written before the implementation, in a
// separate session, from the approved spec (v2). PR 271-0 ships it with no app
// code, so it is red on main by design, until 271a merges: lib/signUpInput.ts
// and lib/terms.ts don't exist, so the dynamic import rejects. No database and
// no server.
//
// The modules are imported by a computed path, so `tsc` doesn't resolve them
// and typecheck stays green on main.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const INPUT = path.join(ROOT, "lib", "signUpInput.ts");
const TERMS = path.join(ROOT, "lib", "terms.ts");

type Input = {
  normalizeSignUpEmail: (input: unknown) => string | null;
  normalizeOwnerName: (input: unknown) => string | null;
  OWNER_NAME_MAX: number;
};

/** U+200F and U+202E, written as code points: no invisible character in this file. */
const RLM = String.fromCodePoint(0x200f);
const RLO = String.fromCodePoint(0x202e);

describe("sign-up input rules (#271)", () => {
  it("T1: the sign-up email is lower-cased without invisible marks and is never a phone; an owner name holds 1 to 100 code points and no control character; the terms version fits the CHECK", async () => {
    const { normalizeSignUpEmail, normalizeOwnerName, OWNER_NAME_MAX } = (await import(/* @vite-ignore */ INPUT)) as Input;
    const { TERMS_VERSION } = (await import(/* @vite-ignore */ TERMS)) as { TERMS_VERSION: string };

    const email = (input: unknown) => normalizeSignUpEmail(input);
    /** 254 characters, the longest email, and one more. */
    const longest = `${"a".repeat(254 - "@clinic.test".length)}@clinic.test`;
    expect({
      "upper case": email("Owner@Clinic.TEST"),
      "invisible marks and space around it": email(`  ${RLM}own${RLO}er@clinic.test${RLM} `),
      "254 characters": email(longest),
      "255 characters": email(`a${longest}`),
      "a phone": email("+966500000001"),
      "a phone with separators": email("+966 50 000 0001"),
      "no @": email("owner.clinic.test"),
      "no dot in the domain": email("owner@clinic"),
      "a space inside": email("ow ner@clinic.test"),
      "empty": email(""),
      "a number": email(5),
      "null": email(null),
      "undefined": email(undefined),
      "an array": email(["owner@clinic.test"]),
    }).toEqual({
      "upper case": "owner@clinic.test",
      "invisible marks and space around it": "owner@clinic.test",
      "254 characters": longest,
      "255 characters": null,
      "a phone": null,
      "a phone with separators": null,
      "no @": null,
      "no dot in the domain": null,
      "a space inside": null,
      "empty": null,
      "a number": null,
      "null": null,
      "undefined": null,
      "an array": null,
    });

    /** 100 code points that are 200 UTF-16 units. */
    const astral = String.fromCodePoint(0x1d7d8).repeat(100);
    expect({
      OWNER_NAME_MAX,
      "trimmed, marks removed": normalizeOwnerName(`  ${RLM}سارة${RLO} أحمد  `),
      "100 code points": normalizeOwnerName("س".repeat(100)),
      "101 code points": normalizeOwnerName("س".repeat(101)),
      "100 astral code points": normalizeOwnerName(astral),
      "empty": normalizeOwnerName(""),
      "spaces and marks only": normalizeOwnerName(` ${RLM} `),
      "a line break": normalizeOwnerName("سارة\nأحمد"),
      "a NUL": normalizeOwnerName(`سارة${String.fromCodePoint(0)}`),
      "a number": normalizeOwnerName(5),
      "undefined": normalizeOwnerName(undefined),
    }).toEqual({
      OWNER_NAME_MAX: 100,
      "trimmed, marks removed": "سارة أحمد",
      "100 code points": "س".repeat(100),
      "101 code points": null,
      "100 astral code points": astral,
      "empty": null,
      "spaces and marks only": null,
      "a line break": null,
      "a NUL": null,
      "a number": null,
      "undefined": null,
    });

    expect(TERMS_VERSION).toMatch(/^[A-Za-z0-9._-]{1,40}$/);
  });
});
