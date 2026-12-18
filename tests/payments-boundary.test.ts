import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// T13 and T14 of #135 (payment provider interface and a fake provider),
// written before the implementation, in a separate session, from the approved
// spec (v2). No database and no server: they read the tracked source files.
//
// What each does on main, where lib/server/payments/ doesn't exist:
//  - T13 is green: it is a guard. Nothing imports the module or names the
//    variable yet, and the planted files it flags are its proof that it can
//    fail.
//  - T14(a) is red: the directory must exist and hold exactly three files.
//  - T14(b) is green: a guard over code and README, with planted controls. It
//    was run over main and found no key shape and no gateway host.
//
// The scans are pure functions over { path, text } pairs, so the planted
// controls run through the same code as the real files. They use `git
// ls-files` and JS regular expressions, not `git grep`: Apple's git ignores
// `\b` in an ERE. The planted controls of T14(b) are built from parts, so
// this file holds no key shape and no gateway host, and no repo-wide search
// finds one in tests/.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULE_DIR = "lib/server/payments";

type Source = { path: string; text: string };

const SCRIPT = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const SCAN_DIRS = ["app/", "lib/", "components/", "scripts/"];

/** Every tracked script file T13 covers: app/, lib/, components/, scripts/ and the root's own .ts and .mjs. */
function trackedSources(): Source[] {
  const listed = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\0")
    .filter((p) => p !== "");
  return listed
    .filter((p) => SCAN_DIRS.some((d) => p.startsWith(d)) || /^[^/]+\.(ts|mjs)$/.test(p))
    .filter((p) => SCRIPT.test(p))
    .sort()
    .map((p) => ({ path: p, text: readFileSync(path.join(ROOT, p), "utf8") }));
}

const inModule = (p: string) => p.startsWith(`${MODULE_DIR}/`);

/* ─── T13: nothing outside the module learns which provider runs ───────── */

/** Every module specifier in `text`: static imports, re-exports, dynamic `import()`, `require()`, and `import("x")` types. */
function specifiers(file: string, text: string): string[] {
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.jsx$/.test(file) ? ts.ScriptKind.JSX : /\.(js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      found.push(node.moduleReference.expression.text);
    }
    if (ts.isCallExpression(node)) {
      const arg = node.arguments[0];
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isImport || isRequire) && arg && ts.isStringLiteralLike(arg)) found.push(arg.text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) found.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The module a specifier names, as a path from the repo root; null for a package. */
function resolveId(from: string, spec: string): string | null {
  let id: string;
  if (spec.startsWith("@/")) id = path.posix.normalize(spec.slice(2));
  else if (spec.startsWith(".")) id = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  else return null;
  return id.replace(/\/+$/, "").replace(SCRIPT, "");
}

/** Everything T13 forbids in files outside the module, one string per problem. */
function boundaryProblems(sources: Source[]): string[] {
  const problems: string[] = [];
  for (const s of sources) {
    if (inModule(s.path)) continue;
    for (const spec of specifiers(s.path, s.text)) {
      const id = resolveId(s.path, spec);
      if (id === null) continue;
      const reachesIn = id === MODULE_DIR || id.startsWith(`${MODULE_DIR}/`);
      if (reachesIn && id !== MODULE_DIR && id !== `${MODULE_DIR}/index`) {
        problems.push(`${s.path}: imports ${spec}, a file inside ${MODULE_DIR} that is not its index`);
      }
    }
    if (s.text.includes("MADA_PAYMENTS")) problems.push(`${s.path}: names MADA_PAYMENTS`);
    if (s.text.includes("createFakeProvider")) problems.push(`${s.path}: names createFakeProvider`);
  }
  return problems.sort();
}

/* ─── T14(a): no network code, no other env read, no gateway SDK ───────── */

const NETWORK = ["fetch(", "http://", "https://", "node:http", "node:https", "node:net", "XMLHttpRequest", "WebSocket"];
const ALLOWED_ENV = ["MADA_PAYMENTS", "RAILWAY_ENVIRONMENT_NAME"];
/** `process.env` by dot or bracket, with the name read after it, when it is a literal. */
const ENV_READ = /process\s*(?:\??\.\s*env|\[\s*["']env["']\s*\])\s*(?:\??\.\s*([A-Za-z_$][\w$]*)|\[\s*["']([^"']*)["']\s*\])?/g;

/** What is wrong with the module's files: network text, and any env read but the two allowed names. */
function moduleProblems(sources: Source[]): string[] {
  const problems: string[] = [];
  for (const s of sources) {
    for (const token of NETWORK) if (s.text.includes(token)) problems.push(`${s.path}: contains ${token}`);
    for (const m of s.text.matchAll(ENV_READ)) {
      const name = m[1] ?? m[2];
      if (name === undefined) problems.push(`${s.path}: reads process.env without a literal name`);
      else if (!ALLOWED_ENV.includes(name)) problems.push(`${s.path}: reads env ${name}`);
    }
  }
  return problems.sort();
}

const GATEWAY_SDK = /moyasar|tap-?payments|hyperpay|stripe|checkout/i;
/** The dependency names that look like a payment gateway's SDK. */
const sdkNames = (pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }) =>
  [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})].filter((n) => GATEWAY_SDK.test(n)).sort();

/* ─── T14(b): no key shape or gateway host in code or README ───────────── */

const KEY_SHAPE = /\b[sp]k_(live|test)_[A-Za-z0-9]{8,}/;
const GATEWAY_HOST = /moyasar\.com|tap\.company|oppwa\.com|hyperpay/i;

/** The files whose text holds a key shape or a gateway host. */
const gatewayHits = (sources: Source[]) => sources.filter((s) => KEY_SHAPE.test(s.text) || GATEWAY_HOST.test(s.text)).map((s) => s.path).sort();

/** T13's file list plus the module and README.md. */
function scanSources(): Source[] {
  const readme = { path: "README.md", text: readFileSync(path.join(ROOT, "README.md"), "utf8") };
  return [...trackedSources(), readme];
}

describe("the payments module stays behind its index (#135)", () => {
  it("T13: no file outside lib/server/payments imports a file inside it but the index, or names MADA_PAYMENTS or createFakeProvider; planted files are flagged", () => {
    // Controls: each planted file is flagged, with the reason.
    const planted: [Source, string][] = [
      [{ path: "app/x.ts", text: 'import { createFakeProvider } from "@/lib/server/payments/fake";' }, "a deep alias import (and the name)"],
      // In lib/server/other/, "../payments/types" is lib/server/payments/types; from lib/server/x.ts it would be lib/payments/types.
      [{ path: "lib/server/other/x.ts", text: 'import type { MaskedCard } from "../payments/types";' }, "a relative type import"],
      [{ path: "instrumentation.ts", text: 'export async function register() { await import("./lib/server/payments/fake"); }' }, "a dynamic import in a root file"],
      [{ path: "app/y.ts", text: 'export const v = process["env"].MADA_PAYMENTS;' }, "a bracket read of the variable"],
    ];
    for (const [source, why] of planted) {
      expect(boundaryProblems([source]), `T13 control: ${why}`).not.toEqual([]);
    }
    expect(boundaryProblems([planted[0][0]]).join("\n")).toContain("not its index");
    expect(boundaryProblems([planted[1][0]]).join("\n")).toContain("not its index");
    expect(boundaryProblems([planted[2][0]]).join("\n")).toContain("not its index");
    expect(boundaryProblems([planted[3][0]]).join("\n")).toContain("names MADA_PAYMENTS");
    expect(boundaryProblems([planted[0][0]]).join("\n")).toContain("names createFakeProvider");
    // The clean forms are not flagged, and the module's own files are skipped.
    expect(boundaryProblems([{ path: "app/z.ts", text: 'import { paymentProvider } from "@/lib/server/payments";' }]), "T13 control: the index by alias").toEqual([]);
    expect(boundaryProblems([{ path: "lib/server/z.ts", text: 'import { paymentProvider } from "./payments/index";' }]), "T13 control: the index file").toEqual([]);
    expect(boundaryProblems([{ path: `${MODULE_DIR}/index.ts`, text: 'import { createFakeProvider } from "./fake"; // MADA_PAYMENTS' }]), "T13 control: inside the module").toEqual([]);

    const files = trackedSources();
    expect(files.length, "T13: the scan sees the tracked files").toBeGreaterThan(50);
    expect(boundaryProblems(files), "T13: files outside the module that reach into it or know which provider runs").toEqual([]);
  });

  it("T14(a): lib/server/payments holds exactly fake.ts, index.ts and types.ts, with no network code, no env read but the two variables, and package.json names no gateway SDK", () => {
    // Controls, run through the same code.
    for (const text of ["await fetch(url)", 'const u = "http://x";', 'const u = "https://x";', 'import "node:http";', 'import "node:https";', 'import "node:net";', "new XMLHttpRequest()", "new WebSocket(u)"]) {
      expect(moduleProblems([{ path: "p.ts", text }]), `T14(a) control: ${text}`).not.toEqual([]);
    }
    for (const text of ["process.env.SECRET_X", 'process.env["SECRET_X"]', 'process["env"].SECRET_X', 'process["env"]["SECRET_X"]', "const { A } = process.env;", "process.env[name]", "const e = process.env;"]) {
      expect(moduleProblems([{ path: "p.ts", text }]), `T14(a) control: ${text}`).not.toEqual([]);
    }
    expect(
      moduleProblems([{ path: "p.ts", text: 'const a = process.env.MADA_PAYMENTS?.trim(); const b = process.env["RAILWAY_ENVIRONMENT_NAME"]; const c = process["env"].MADA_PAYMENTS;' }]),
      "T14(a) control: the two allowed names, in each form",
    ).toEqual([]);
    expect(sdkNames({ dependencies: { react: "1", "@moyasar/sdk": "1" }, devDependencies: { "tap-payments": "1", Stripe: "1" } }), "T14(a) control: SDK names").toEqual(["@moyasar/sdk", "Stripe", "tap-payments"].sort());
    expect(sdkNames({ dependencies: { "checkout-sdk-node": "1", hyperpay: "1" } }).length, "T14(a) control: more SDK names").toBe(2);
    expect(sdkNames({ dependencies: { next: "1", pg: "1" }, devDependencies: { vitest: "1" } }), "T14(a) control: ordinary names").toEqual([]);

    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as Parameters<typeof sdkNames>[0];
    expect(sdkNames(pkg), "T14(a): gateway SDKs in package.json").toEqual([]);

    const dir = path.join(ROOT, MODULE_DIR);
    expect(existsSync(dir) ? readdirSync(dir).sort() : "(the directory is missing)", `T14(a): files in ${MODULE_DIR}`).toEqual(["fake.ts", "index.ts", "types.ts"]);
    const own = readdirSync(dir).sort().map((f) => ({ path: `${MODULE_DIR}/${f}`, text: readFileSync(path.join(dir, f), "utf8") }));
    expect(moduleProblems(own), "T14(a): network code or other env reads in the module").toEqual([]);
  });

  it("T14(b): no tracked code, the payments module or README.md holds a gateway key shape or a gateway host; planted strings are flagged", () => {
    // Every control is built from parts: this file holds no shape and no host.
    const keys = ["sk_" + "live_" + "Ab12Cd34Ef56", "sk_" + "test_" + "Ab12Cd34Ef56", "pk_" + "test_" + "Ab12Cd34Ef56"];
    const hosts = [
      "await fetch('https://api." + "moyasar" + ".com/v1/payments');",
      "const h = 'tap" + ".company';",
      "const h = 'eu-test.opp" + "wa.com';",
      "// Hyper" + "Pay",
    ];
    for (const text of [...keys, ...hosts]) {
      expect(gatewayHits([{ path: "planted.ts", text }]), `T14(b) control: ${text}`).toEqual(["planted.ts"]);
    }
    const clean = [
      "const ids = ['pay_fake_abcdefgh_1', 'tok_fake_abcdefgh_2'];",
      "const short = 'pk_" + "test_abc';",
      "// payments are handled elsewhere",
      "// a bare moyasar with no domain",
    ].join("\n");
    expect(gatewayHits([{ path: "clean.ts", text: clean }]), "T14(b) control: clean text").toEqual([]);

    const files = scanSources();
    expect(files.some((f) => f.path === "README.md")).toBe(true);
    expect(files.length, "T14(b): the scan sees the tracked files").toBeGreaterThan(50);
    expect(gatewayHits(files), "T14(b): files holding a key shape or a gateway host").toEqual([]);
  });
});
