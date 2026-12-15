import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// PL8 of #128 (plans with per-seat prices), written before the
// implementation, in a separate session, from the approved spec (v2). No
// database and no server: it reads the tracked source files. "No price in
// code" is proved by four checks, because an unknown number can't be grepped:
//  (a) only scripts/founder.mjs writes `plans`;
//  (b) the one INSERT INTO plans there holds only placeholders;
//  (c) no price- or halala-named thing is assigned a number, and the README
//      has no `--price-halalas <number>`.
//
// What each does on main, where founder.mjs has no plans writer:
//  - PL8(a) is red: no file writes plans, so the list is [] and not
//    ["scripts/founder.mjs"].
//  - PL8(b) is red: founder.mjs has no INSERT INTO plans, and the test wants
//    exactly one.
//  - PL8(c) is green: it is a guard, and the planted strings it flags are
//    its proof that it can fail.
//
// The scan is a set of pure functions over { path, text } pairs, so the
// planted-string controls run through the same code as the real files. It
// uses `git ls-files` and JS regular expressions, not `git grep`: Apple's git
// ignores `\b` in an ERE.
//
// Traps for 128a's own text: a second `INSERT INTO plans` or `UPDATE plans`
// (in a comment, the README or the migration's header) breaks (a) or (b), and
// a constant such as `PRICE_MAX_DIGITS = 9` breaks (c).

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FOUNDER = "scripts/founder.mjs";

type Source = { path: string; text: string };

/** The tracked directories PL8 scans, besides the root's own .ts and .mjs files and README.md. */
const DIRS = ["migrations/", "lib/", "app/", "components/", "scripts/"];
const TEXT_FILE = /\.(ts|tsx|js|mjs|cjs|sql|md|json|css)$/;

/** Every tracked file PL8 covers, read as text. */
function trackedSources(): Source[] {
  const listed = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter((p) => p !== "");
  return listed
    .filter((p) => DIRS.some((d) => p.startsWith(d)) || /^[^/]+\.(ts|mjs)$/.test(p) || p === "README.md")
    .filter((p) => TEXT_FILE.test(p))
    .sort()
    .map((p) => ({ path: p, text: readFileSync(path.join(ROOT, p), "utf8") }));
}

/** A statement that writes the plans table, in any of five forms (the spec's expression). */
const WRITER = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|COPY|TRUNCATE)\s+(public\.)?"?plans"?\b/i;

/** The files whose text holds a plans writer, sorted. */
const writers = (sources: Source[]) => sources.filter((s) => WRITER.test(s.text)).map((s) => s.path).sort();

/** The text between the parenthesis that opens at `open` and its match, or null when there is none. */
function balanced(text: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return null;
}

/** `s` split at the commas that sit outside parentheses and quotes, each part trimmed. */
function topLevelItems(s: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      items.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  items.push(s.slice(start).trim());
  return items;
}

/** What one `INSERT INTO plans … VALUES (…)` statement wrote: the items of its VALUES list. */
type Insert = { values: string[] };

/** Every `INSERT INTO plans` in `text`: its VALUES items, or `null` for one whose VALUES list can't be read. */
function insertsOf(text: string): (Insert | null)[] {
  const out: (Insert | null)[] = [];
  const head = /INSERT\s+INTO\s+(public\.)?"?plans"?\b/gi;
  for (let m = head.exec(text); m !== null; m = head.exec(text)) {
    const rest = text.slice(m.index + m[0].length);
    const values = /\bVALUES\s*\(/i.exec(rest);
    const list = values === null ? null : balanced(rest, values.index + values[0].length - 1);
    out.push(list === null ? null : { values: topLevelItems(list) });
  }
  return out;
}

/** A VALUES item that carries no amount: a bound parameter, or the database clock. */
const PLACEHOLDER = /^(\$[0-9]+|clock_timestamp\(\))$/;

/** The items of a VALUES list that are not placeholders. A statement that can't be read counts as one item. */
const nonPlaceholders = (insert: Insert | null) => (insert === null ? ["(unreadable VALUES list)"] : insert.values.filter((v) => !PLACEHOLDER.test(v)));

/** A name with price or halala in it, assigned a number on the same line (the spec's expression). */
const PRICE_ASSIGNED = /(price|halala)[A-Za-z_]*["'`]?\s*[:=]\s*[-+]?[0-9]/i;
/** The README gives the founder command a number for the price. */
const README_PRICE = /--price-halalas[= ]+[0-9]/;

/** `path:line` for every line that holds an amount-shaped assignment, and every README line that gives the command a price. */
function priceHits(sources: Source[]): string[] {
  const hits: string[] = [];
  for (const s of sources) {
    s.text.split("\n").forEach((line, i) => {
      if (PRICE_ASSIGNED.test(line) || (s.path === "README.md" && README_PRICE.test(line))) hits.push(`${s.path}:${i + 1}`);
    });
  }
  return hits;
}

/** The four planted amounts of the spec's control, each as the file it would sit in. */
const PLANTED_AMOUNTS: Source[] = [
  { path: "lib/planted-const.ts", text: "const PRICE_HALALAS = 9900;" },
  { path: "lib/planted-prop.ts", text: "const row = { pricePerSeatHalalas: 29900 };" },
  { path: "lib/planted-json.json", text: '{ "price_per_seat_halalas": 100 }' },
  { path: "README.md", text: "node scripts/founder.mjs --plan-code clinic --price-halalas 29900" },
];

/** A planted writer with amounts in its VALUES list. */
const PLANTED_INSERT: Source = {
  path: "migrations/planted.sql",
  text: "INSERT INTO plans(code, version, price_per_seat_halalas) VALUES ('clinic', 1, 9900);",
};

describe("no plan or price is written by any file but the founder script (#128)", () => {
  it(
    "PL8(a): the tracked files that write the plans table are exactly scripts/founder.mjs, and the scan sees a planted INSERT and an UPDATE",
    () => {
      // Control: the same function flags a planted writer, in each of the five forms.
      const forms = [
        "INSERT INTO plans(code) VALUES ('x')",
        "UPDATE plans SET active = false",
        "DELETE FROM public.plans",
        "COPY plans FROM stdin",
        'TRUNCATE "plans"',
      ];
      expect(
        writers(forms.map((text, i) => ({ path: `planted-${i}.sql`, text }))),
        "PL8(a) control: files the scan flags among five planted writers",
      ).toEqual(forms.map((_, i) => `planted-${i}.sql`));
      expect(writers([PLANTED_INSERT]), "PL8(a) control: the planted INSERT").toEqual([PLANTED_INSERT.path]);
      expect(writers([{ path: "planted-clean.sql", text: "SELECT * FROM plans; -- update the plans table" }]), "PL8(a) control: a read and prose").toEqual([]);

      expect(writers(trackedSources()), "PL8(a): tracked files that write plans").toEqual([FOUNDER]);
    },
  );

  it(
    "PL8(b): founder.mjs has exactly one INSERT INTO plans, and its VALUES list holds only $n placeholders and clock_timestamp()",
    () => {
      // Control: a planted amount in a VALUES list is seen; a placeholder list is not.
      const planted = insertsOf(PLANTED_INSERT.text);
      expect(planted.length, "PL8(b) control: INSERTs read in the planted text").toBe(1);
      expect(nonPlaceholders(planted[0] ?? null), "PL8(b) control: the planted VALUES items that aren't placeholders").toEqual(["'clinic'", "1", "9900"]);
      const clean = insertsOf("INSERT INTO plans(a, b, c) VALUES ($1, $2, clock_timestamp()) RETURNING *");
      expect(clean.map((i) => nonPlaceholders(i)), "PL8(b) control: a list of placeholders").toEqual([[]]);

      const founder = trackedSources().find((s) => s.path === FOUNDER);
      expect(founder, "PL8(b): scripts/founder.mjs is tracked").toBeDefined();
      const inserts = insertsOf(founder?.text ?? "");
      expect(inserts.length, "PL8(b): INSERT INTO plans statements in founder.mjs").toBe(1);
      expect(inserts.map((i) => nonPlaceholders(i)), "PL8(b): VALUES items that aren't $n or clock_timestamp()").toEqual([[]]);
    },
  );

  it(
    "PL8(c): no price- or halala-named name is assigned a number in the tracked code, migrations or README, and the README gives --price-halalas no number",
    () => {
      // Control: each of the four planted amounts is flagged by the same function.
      expect(
        PLANTED_AMOUNTS.map((s) => priceHits([s]).length > 0),
        "PL8(c) control: the four planted amounts, flagged",
      ).toEqual([true, true, true, true]);
      expect(
        priceHits([{ path: "lib/planted-clean.ts", text: "const label = 'price per seat';\nconst pricePerSeat = row.price;" }]),
        "PL8(c) control: names with no number assigned",
      ).toEqual([]);

      expect(priceHits(trackedSources()), "PL8(c): lines that assign a number to a price- or halala-named thing").toEqual([]);
    },
  );
});
