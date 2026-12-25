import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T1–T3 of #272 (Terms and privacy pages), written before the implementation,
// in a separate session, from the approved spec. PR 272-0 ships them with no
// app code. T2 and T3 are red on main by design, until 272a merges:
// lib/terms.ts exports no TERMS_DATE, and neither the two pages nor
// components/legal/LegalPage.tsx exists. T1 is green on main by design: it
// guards that lib/terms.ts stays free of imports, so the sign-up screens can
// use it. No database and no server.
//
// lib/terms.ts is imported by a computed path, so `tsc` doesn't resolve its
// exports and typecheck stays green on main.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TERMS = path.join(ROOT, "lib", "terms.ts");
const LEGAL_PAGE = "components/legal/LegalPage.tsx";
const FILES = ["app/terms/page.tsx", "app/privacy/page.tsx", LEGAL_PAGE];

type Terms = { TERMS_VERSION: string; TERMS_DATE: string };
const terms = async () => (await import(/* @vite-ignore */ TERMS)) as Terms;

const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

describe("#272 the terms version and date (272-0)", () => {
  it("T1: lib/terms.ts imports and re-exports nothing, and the terms version fits the CHECK", async () => {
    const source = read("lib/terms.ts");
    // Statements only: the file's comment may use the word "import".
    expect(source.match(/^[ \t]*import\b.*$|^[ \t]*export\b[^;]*?\bfrom[ \t]*["'].*$/gm) ?? []).toEqual([]);

    const { TERMS_VERSION } = await terms();
    expect(TERMS_VERSION).toMatch(/^[A-Za-z0-9._-]{1,40}$/);
  });

  it("T2: TERMS_DATE is a real calendar date written YYYY-MM-DD", async () => {
    const { TERMS_DATE } = await terms();

    expect(TERMS_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(`${TERMS_DATE}T00:00:00Z`).toISOString().slice(0, 10)).toBe(TERMS_DATE);
  });

  it("T3: the two pages and LegalPage exist, LegalPage imports the version and date from lib/terms, and none of the three writes either out", async () => {
    expect(FILES.filter((file) => !existsSync(path.join(ROOT, file)))).toEqual([]);

    const imported = [...read(LEGAL_PAGE).matchAll(/^[ \t]*import\s*\{([^}]*)\}\s*from\s*["']@\/lib\/terms["']/gm)]
      .flatMap((match) => match[1].split(","))
      .map((name) => name.trim());
    expect(imported).toEqual(expect.arrayContaining(["TERMS_VERSION", "TERMS_DATE"]));

    const { TERMS_VERSION, TERMS_DATE } = await terms();
    expect([TERMS_VERSION, TERMS_DATE]).toEqual([expect.stringMatching(/./), expect.stringMatching(/./)]);
    const written = FILES.flatMap((file) =>
      [TERMS_VERSION, TERMS_DATE].filter((value) => read(file).includes(value)).map((value) => `${file}: ${value}`),
    );
    expect(written).toEqual([]);
  });
});
