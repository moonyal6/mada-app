import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T10 (its static part) and T13 of #270 (Printable session report with the
// clinic's identity), written before the implementation, in a separate
// session, from the approved spec (v2). PR 270-0 ships them with no app code,
// so both are red on main by design, until 270a merges: neither new file
// exists and globals.css has no .rp print rules. No database and no server;
// the files are read as text. The other cases are in
// pg-report-print.test.ts.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

const NEW_FILES = ["app/report/[id]/page.tsx", "components/report/PrintButton.tsx"];
const ALLOWANCE = ["server/claude", "reserveReport", "settleReport", "/api/report"];

/** The bodies of every `@media print` block, comments already removed. */
function printBlocks(css: string): string[] {
  const blocks: string[] = [];
  for (const m of css.matchAll(/@media\s+print\s*\{/g)) {
    const from = m.index + m[0].length;
    let depth = 1;
    let at = from;
    for (; at < css.length && depth > 0; at++) {
      if (css[at] === "{") depth++;
      else if (css[at] === "}") depth--;
    }
    blocks.push(css.slice(from, at - 1));
  }
  return blocks;
}

/** What the rules of `blocks` declare for exactly `selector`, later ones winning. */
function declared(blocks: string[], selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const block of blocks) {
    for (const rule of block.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = rule[1].split(",").map((s) => s.trim().replace(/\s+/g, " "));
      if (!selectors.includes(selector)) continue;
      for (const d of rule[2].split(";")) {
        const colon = d.indexOf(":");
        if (colon > 0) out[d.slice(0, colon).trim()] = d.slice(colon + 1).trim();
      }
    }
  }
  return out;
}

describe("#270 the printable report, read as text (270-0)", () => {
  it("T10: the report page and its print button exist and mention neither the model module, the allowance calls nor /api/report", () => {
    // Mistake caught: printing that costs report allowance.
    const found = Object.fromEntries(
      NEW_FILES.map((file) => {
        if (!existsSync(path.join(ROOT, file))) return [file, "missing"];
        const text = read(file);
        return [file, ALLOWANCE.filter((word) => text.includes(word))];
      }),
    );
    expect(found).toEqual(Object.fromEntries(NEW_FILES.map((file) => [file, []])));
  });

  it("T13: globals.css has the print rules of D12 and no @page rule", () => {
    // Mistake caught: page-break rules removed.
    const css = read("app/globals.css").replace(/\/\*[\s\S]*?\*\//g, "");
    const blocks = printBlocks(css);
    const has = (selector: string, properties: string[]) => {
      const d = declared(blocks, selector);
      return Object.fromEntries(properties.map((p) => [p, d[p] ?? null]));
    };
    expect({
      ".rp": has(".rp", ["border", "padding"]),
      ".rp-body h4": has(".rp-body h4", ["break-after"]),
      ".rp-body li": has(".rp-body li", ["break-inside", "orphans", "widows"]),
      ".rp-body p": has(".rp-body p", ["orphans", "widows"]),
      ".rp-head": has(".rp-head", ["break-inside"]),
      ".rp-info": has(".rp-info", ["break-inside"]),
      ".rp-seal": has(".rp-seal", ["break-inside", "break-before"]),
      "@page": /@page\b/.test(css),
    }).toEqual({
      ".rp": { border: "none", padding: "0" },
      ".rp-body h4": { "break-after": "avoid" },
      ".rp-body li": { "break-inside": "avoid", orphans: "3", widows: "3" },
      ".rp-body p": { orphans: "3", widows: "3" },
      ".rp-head": { "break-inside": "avoid" },
      ".rp-info": { "break-inside": "avoid" },
      ".rp-seal": { "break-inside": "avoid", "break-before": "avoid" },
      "@page": false,
    });
  });
});
