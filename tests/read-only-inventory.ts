import ts from "typescript";

// The read-only inventory of #131 (a clinic whose subscription is read_only
// keeps reading and can't add): every API handler with the one word that says
// whether the read-only gate guards it, and the pure checker that compares
// that list with the source tree. Data and a checker, not a test:
// tests/read-only-inventory.test.ts runs it (RI1, RI2).
//
// Red on main: the gate (`refuseIfReadOnly` in lib/server/clinic.ts) doesn't
// exist yet, so each of the 11 refused handlers fails rule r2 in RI1. The
// checker itself is green on main (RI2 uses synthetic trees only).
//
// #132 (PR 132-0, tests only): `GET /api/export` joins the map as `read`
// (#131 D11: the owner's export works in every status, read-only included).
// RI1 is red on main by design, until 132a merges: the tree has 32 route
// files, not 33. RI2 stays green.
//
// #137 (PR 137-0, tests only): `GET /api/subscription/invoices/x`, the owner's
// invoice download, joins the map as `read` (it works in every status,
// read-only included, and writes nothing). RI1 is red on main by design,
// until 137a merges: the tree has 33 route files, not 34. RI2 stays green.
//
// A new route fails RI1 (r1) until someone adds it here as refused,
// open-write, read or no-clinic-data. The checker doesn't force a route to be
// refused; it forces the choice to be written down. #132 (export), #137 (the
// billing page) and #138 (paying) must classify their handlers `read` or
// `open-write`; RI1 then fails if any of them calls the gate.
//
// No app code is imported: the tree is read as text and parsed with the
// TypeScript parser. `readOnlyProblems` reads no file.

/** How a handler stands towards the read-only gate. */
export type ReadOnlyClass =
  | "refused" // answers 403 clinic_read_only while the clinic is read-only
  | "open-write" // writes, and stays open (D4)
  | "read" // reads only
  | "no-clinic-data"; // touches no clinic data

/** A source tree: path from the repo root (with `/` separators) to the file's text. */
export type Tree = Record<string, string>;

/** D4's handlers (52 after #275 (PR 275-0); 51 after #271 (PR 271-0); 49 after #269 (PR 269-0); 48 after #268 (PR 268-0); 45 after #267 (PR 267-0); 44 after #265 PR 265b-0; 43 after #262): `METHOD /url`, each `[param]` as `x`. */
export const READ_ONLY: Record<string, ReadOnlyClass> = {
  // Refused (14). #268 (PR 268-0): was 12.
  "POST /api/patients": "refused",
  "POST /api/sessions": "refused",
  "POST /api/sessions/x/consent": "refused",
  "POST /api/recordings": "refused",
  "PUT /api/recordings/x/segments/x": "refused",
  "POST /api/recordings/x/segments/x/retry": "refused",
  "POST /api/sessions/x/suggest": "refused",
  "POST /api/report": "refused",
  "POST /api/exercises": "refused",
  "POST /api/staff": "refused",
  "POST /api/staff/x/reactivate": "refused",
  // #267 (PR 267-0): red on main until 267a merges, by design.
  "PUT /api/clinic/profile": "refused",
  // #268 (PR 268-0): red on main until 268a merges, by design.
  "PUT /api/clinic/logo": "refused",
  "DELETE /api/clinic/logo": "refused",

  // Open writes (5). #271 (PR 271-0): one more, sign-up. #262 (PR 262-0): the appointments, invoices and inventory writes are gone.
  "PATCH /api/sessions/x": "open-write",
  "POST /api/sessions/x/finish": "open-write",
  "POST /api/staff/x/deactivate": "open-write",
  "POST /api/handout/x/log": "open-write",
  // #271 (PR 271-0): red on main until 271a merges, by design. Sign-up creates a clinic; there is none to be read-only.
  "POST /api/auth/signup": "open-write",

  // Reads (16). #275 (PR 275-0): one more, the impact numbers. #269 (PR 269-0): one more, the handout's logo. #268 (PR 268-0): one more, the logo; the count before it was one short. #262 (PR 262-0): the appointments, invoices and inventory reads are gone.
  "GET /api/patients": "read",
  "GET /api/patients/x": "read",
  "GET /api/patients/x/audit": "read",
  "GET /api/export": "read",
  "GET /api/sessions": "read",
  "GET /api/sessions/x": "read",
  "GET /api/recordings/x": "read",
  "GET /api/dashboard": "read",
  "GET /api/followup": "read",
  "GET /api/staff": "read",
  "GET /api/stt": "read",
  "GET /api/auth/session": "read",
  "GET /api/subscription/invoices/x": "read",
  // #268 (PR 268-0): red on main until 268a merges, by design.
  "GET /api/clinic/logo": "read",
  // #269 (PR 269-0): red on main until 269a merges, by design.
  "GET /api/handout/x/logo": "read",
  // #275 (PR 275-0): red on main until 275a merges, by design.
  "GET /api/impact": "read",

  // #138 (PR 138b-0): red on main until 138b merges, by design. Checkout, return
  // and webhook write and stay open in every status; simulate touches no clinic data.
  "POST /api/subscription/checkout": "open-write",
  "GET /api/subscription/checkout/return": "open-write",
  "POST /api/payments/webhook": "open-write",
  "POST /api/payments/simulate": "no-clinic-data",
  // #139 (PR 139b-0): red on main until 139b merges, by design. The renewals pass
  // writes with no session and stays open in every status.
  "POST /api/payments/renewals": "open-write",
  // #265 (PR 265b-0): red on main until 265b merges, by design. The cleanup deletes files only, answers on a bearer secret and has no clinic to be read-only.
  "POST /api/audio/cleanup": "open-write",
  // #140 (PR 140c-0): red on main until 140c merges, by design. The owner pays the
  // open renewal invoice, also while the clinic is read_only (D12).
  "POST /api/subscription/pay": "open-write",
  // #141 (PR 141c-0): red on main until 141c merges, by design. The owner's plan or
  // seat change writes (a schedule, an undo, a hosted payment) and stays open: the
  // database refuses anything but an active clinic (D13).
  "POST /api/subscription/change": "open-write",
  "POST /api/subscription/change/undo": "open-write",
  // #142 (PR 142c-0): red on main until 142c merges, by design. The owner's cancel
  // and undo write and stay open: the database refuses every status but the right
  // one (D2, D3).
  "POST /api/subscription/cancel": "open-write",
  "POST /api/subscription/cancel/undo": "open-write",

  // No clinic data (6). #271 (PR 271-0): one more, the sign-up code request.
  "POST /api/auth/code": "no-clinic-data",
  "POST /api/auth/code/check": "no-clinic-data",
  "POST /api/auth/signout": "no-clinic-data",
  // #271 (PR 271-0): red on main until 271a merges, by design.
  "POST /api/auth/signup/code": "no-clinic-data",
  "GET /api/debug/sentry": "no-clinic-data",
  "POST /api/debug/sentry": "no-clinic-data",
};

const GATE = "refuseIfReadOnly";
const GATE_MODULE = "@/lib/server/clinic";
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const ROUTE_FILE = /^app\/api\/(?:.*\/)?route\.ts$/;

/** A route file's URL as pg-gate prints it: `/api/…` with each `[param]` segment as `x`. */
const urlOf = (routeFile: string) =>
  routeFile
    .slice("app".length, -"/route.ts".length)
    .split("/")
    .map((segment) => (/^\[.*\]$/.test(segment) ? "x" : segment))
    .join("/");

const hasExport = (node: ts.Node) =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

type Handler = { key: string; file: string; fn: ts.Node | null };
type FileInfo = {
  /** The local name the file gives the gate when it imports it from lib/server/clinic, else null. */
  importedAs: string | null;
  handlers: Handler[];
};

/** The function node of the top-level declaration `name`: a function, or a const's initializer. */
function declaration(source: ts.SourceFile, name: string): ts.Node | null {
  for (const st of source.statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === name) return st;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return d.initializer;
      }
    }
  }
  return null;
}

/** Every exported handler of a route file, following `export { h as GET }`, and how it imports the gate. */
function inspectFile(file: string, text: string): FileInfo {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let importedAs: string | null = null;
  const found = new Map<string, ts.Node | null>();

  for (const st of source.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text === GATE_MODULE) {
      const bindings = st.importClause?.namedBindings;
      if (st.importClause && !st.importClause.isTypeOnly && bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (!el.isTypeOnly && (el.propertyName ?? el.name).text === GATE) importedAs = el.name.text;
        }
      }
    }
    if (ts.isFunctionDeclaration(st) && st.name && hasExport(st) && METHODS.includes(st.name.text)) {
      found.set(st.name.text, st);
    }
    if (ts.isVariableStatement(st) && hasExport(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && METHODS.includes(d.name.text)) found.set(d.name.text, d.initializer ?? null);
      }
    }
    if (ts.isExportDeclaration(st) && !st.isTypeOnly && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        if (el.isTypeOnly || !METHODS.includes(el.name.text)) continue;
        found.set(el.name.text, declaration(source, (el.propertyName ?? el.name).text));
      }
    }
  }

  const handlers = [...found.entries()].map(([method, fn]) => ({ key: `${method} ${urlOf(file)}`, file, fn }));
  return { importedAs, handlers };
}

/** Whether `fn` holds a CallExpression whose callee is the identifier `name`. */
function callsIdentifier(fn: ts.Node, name: string): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/** Whether `fn` holds an Identifier named one of `names`. Comments are not nodes. */
function referencesIdentifier(fn: ts.Node, names: string[]): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isIdentifier(node) && names.includes(node.text)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/**
 * Every way `tree` disagrees with `map`, one string per problem, each
 * starting with its rule, sorted; `[]` when they agree.
 *
 *  r1. The map's keys equal the handler keys: `handlerKeys`, and the handlers
 *      found in the tree's route files. Reports unlisted and stale keys.
 *  r2. Each `refused` handler's file imports `refuseIfReadOnly` from
 *      `@/lib/server/clinic`, and the handler's exported function (found
 *      through `export { h as GET }` too) contains a CallExpression whose
 *      callee is `refuseIfReadOnly`. The TS AST is read, so a comment doesn't
 *      count. The problem names what is missing: the import, the call, or
 *      both.
 *  r3. No non-refused handler's function references the identifier, and a
 *      route file with no refused handler doesn't contain the text at all.
 */
export function readOnlyProblems(tree: Tree, map: Record<string, ReadOnlyClass>, handlerKeys: string[]): string[] {
  const problems: string[] = [];
  const files = Object.keys(tree)
    .filter((f) => ROUTE_FILE.test(f))
    .sort();
  const infos = new Map(files.map((f) => [f, inspectFile(f, tree[f])]));
  const treeKeys = new Set<string>();
  for (const info of infos.values()) for (const h of info.handlers) treeKeys.add(h.key);

  // r1.
  const wanted = new Set([...handlerKeys, ...treeKeys]);
  for (const key of wanted) if (!(key in map)) problems.push(`r1: unlisted handler: ${key}`);
  for (const key of Object.keys(map)) {
    if (!handlerKeys.includes(key) && !treeKeys.has(key)) problems.push(`r1: stale key: ${key}`);
  }

  for (const file of files) {
    const info = infos.get(file)!;
    const names = [GATE, ...(info.importedAs !== null ? [info.importedAs] : [])];
    let handlerLevelR3 = false;
    let hasRefused = false;

    for (const h of info.handlers) {
      const cls = map[h.key];
      if (cls === undefined) continue;
      if (cls === "refused") {
        hasRefused = true;
        const missing: string[] = [];
        if (info.importedAs === null) missing.push(`the import of ${GATE} from ${GATE_MODULE}`);
        if (h.fn === null || !callsIdentifier(h.fn, info.importedAs ?? GATE)) missing.push(`a call to ${GATE} in its function`);
        if (missing.length > 0) problems.push(`r2: ${h.key} (${file}) is refused but lacks ${missing.join(" and ")}`);
      } else if (h.fn !== null && referencesIdentifier(h.fn, names)) {
        handlerLevelR3 = true;
        problems.push(`r3: ${h.key} (${file}) is ${cls} but its function references ${GATE}`);
      }
    }

    if (!hasRefused && !handlerLevelR3 && tree[file].includes(GATE)) {
      problems.push(`r3: ${file} has no refused handler but contains the text ${GATE}`);
    }
  }

  return [...new Set(problems)].sort();
}
