import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T1 and T2 of #267 (Clinic profile in settings), written before the
// implementation, in a separate session, from the approved spec (v2). PR 267-0
// ships them with no app code, so both are red on main by design, until 267a
// merges: lib/clinicInput.ts doesn't exist, so its dynamic import rejects.
// No database and no server.
//
// The module is imported by a computed path, so `tsc` doesn't resolve it and
// typecheck stays green on main. Invisible and control characters are built
// from their code points, never written as characters or escapes.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE = path.join(ROOT, "lib", "clinicInput.ts");

type Normalize = (input: unknown) => string | null;
type Mod = { normalizeClinicName: Normalize; normalizeClinicAddress: Normalize; normalizeClinicPhone: Normalize };

const load = async () => (await import(/* @vite-ignore */ MODULE)) as Mod;

const cp = (...points: number[]) => String.fromCodePoint(...points);

/** U+061C, U+200B, U+200F, U+202E, U+2066, U+FEFF and U+00AD: all \p{Cf}. */
const CF = [0x061c, 0x200b, 0x200f, 0x202e, 0x2066, 0xfeff, 0x00ad].map((n) => cp(n));
const LF = cp(0x0a);
const CR = cp(0x0d);
const NEL = cp(0x85);
/** One code point, two UTF-16 units. */
const ASTRAL = cp(0x1d49c);

describe("#267 the clinic's name, address and phone as they are stored (267-0)", () => {
  it("T1: a name and an address are trimmed and lose their format characters; a non-string, an empty or invisible-only value and an inner control character are refused; 100 and 300 code points pass, 101 and 301 fail", async () => {
    const mod = await load();
    const seen: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [fn, max] of [
      ["normalizeClinicName", 100],
      ["normalizeClinicAddress", 300],
    ] as const) {
      const run = (label: string, input: unknown, expected: string | null) => {
        seen[`${fn}: ${label}`] = mod[fn](input);
        want[`${fn}: ${label}`] = expected;
      };
      run("surrounding spaces are trimmed", "  عيادة النور  ", "عيادة النور");
      run("format characters are removed, at the ends and inside", `${CF[2]} عيادة${CF.join("")} النور ${CF[3]}`, "عيادة النور");
      run("a leading LF is trimmed", `${LF}عيادة النور`, "عيادة النور");
      run("a trailing LF is trimmed", `عيادة النور${LF}`, "عيادة النور");

      run("undefined", undefined, null);
      run("null", null, null);
      run("a number", 5, null);
      run("an object", {}, null);
      run("an array", ["عيادة"], null);

      run("empty", "", null);
      run("only spaces", "   ", null);
      run("only format characters", CF.join(""), null);
      run("format characters and a space", `${CF[2]} ${CF[5]}`, null);

      run("an inner LF", `عيادة${LF}النور`, null);
      run("an inner CR", `عيادة${CR}النور`, null);
      run("an inner U+0085", `عيادة${NEL}النور`, null);

      run(`${max} code points`, "ن".repeat(max), "ن".repeat(max));
      run(`${max + 1} code points`, "ن".repeat(max + 1), null);
      run(`${max} astral code points`, ASTRAL.repeat(max), ASTRAL.repeat(max));
      run(`${max + 1} astral code points`, ASTRAL.repeat(max + 1), null);
      run(`${max} code points between spaces and format characters`, ` ${CF[2]}${"ن".repeat(max)}${CF[2]} `, "ن".repeat(max));
    }
    expect(seen).toEqual(want);
  });

  it("T2: a phone in international form is normalised, with Arabic digits and separators; a number without a country code, an email, an empty value and a non-string are refused", async () => {
    const { normalizeClinicPhone } = await load();
    const seen: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    const run = (label: string, input: unknown, expected: string | null) => {
      seen[label] = normalizeClinicPhone(input);
      want[label] = expected;
    };
    run("a landline", "+966112345678", "+966112345678");
    run("a 9200 number", "+966920012345", "+966920012345");
    run("Arabic-Indic digits and spaces", "+٩٦٦ ١١ ٢٣٤ ٥٦٧٨", "+966112345678");
    run("Extended Arabic-Indic digits", "+۹۶۶۱۱۲۳۴۵۶۷۸", "+966112345678");
    run("hyphens, brackets, U+00A0 and a format character", `${CF[2]}+966 (11) 234-${cp(0xa0)}5678 `, "+966112345678");

    run("a local landline", "0112345678", null);
    run("a 9200 number without a country code", "920012345", null);
    run("an email", "owner@clinic.test", null);
    run("empty", "", null);
    run("a number", 966112345678, null);
    run("null", null, null);
    run("undefined", undefined, null);
    expect(seen).toEqual(want);
  });
});
