import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INVENTORY, auditProblems, readTree, type AuditClass, type Inventory, type Tree } from "./audit-inventory";

// AI1 and AI2 of #111 (record who opens a patient's data), written before the
// implementation, in a separate session, from the approved spec (v2). PR
// 111-0 ships them with no app code. No database and no server: the source
// tree is read as text.
//
//  - AI1: the inventory in tests/audit-inventory.ts matches the tree. Red on
//    main by design, until 111a merges, by three rules and no other: rule d
//    (openPatient, openSession and openSessionList aren't exported by
//    lib/server/db.ts), rule i (the three recorded route files don't import
//    them, and app/api/sessions/route.ts imports listSessions) and rule j
//    (INTO audit_events occurs 0 times in db.ts).
//  - AI2: sixteen doctored trees and inventories, each of which must add
//    exactly its named problems to the real tree's own. Green on main by
//    design: it guards the checker, as G4 guards the handout. Main's own
//    failure of AI1 is the seventeenth case.
//
// #112 (PR 112-0, tests only): the inventory gains three recorded classes
// (patient_created, session-change, session_finished) with their gates
// (createPatient, patchSession, finishSession), and rule k, a text count of
// the statements that write `patients` and `sessions`. AI2 gains four
// doctorings, 17 to 20, so twenty in all. Both tests are green on main by
// design, before and after 112a: the three handlers already import their
// functions, and rule k's counts are main's.
//
// #113 (PR 113-0, tests only): the inventory gains a recorded class,
// audit_opened, with its gate (openPatientAudit), the handler GET
// /api/patients/x/audit and the page app/(clinic)/patients/[id]/audit/page.tsx,
// and rule j now wants FROM before the table's name exactly once in db.ts (the
// one reader). AI1 is red on main by design, until 113a merges, with exactly
// four problems: rule a (stale handler GET /api/patients/x/audit), rule b
// (stale file app/(clinic)/patients/[id]/audit/page.tsx), rule d (stale db
// export openPatientAudit) and rule j (no FROM audit_events in db.ts). AI2
// gains two doctorings, 21 and 22, so twenty-two in all; it stays green on
// main and after 113a.
//
// #135 (PR 135-0, tests only): rule h gains `rootServerImports`, a written
// per-file allow-list (instrumentation.ts may import lib/server/payments and
// nothing else), and a listed import that is missing is a problem. AI1 is red
// on main by design, until 135a merges, with exactly four problems: rule e
// (stale server module) for each of lib/server/payments/fake.ts, index.ts and
// types.ts, and rule h (stale root server import: instrumentation.ts imports
// lib/server/payments). AI2 gains three doctorings, 23 to 25, so twenty-five
// in all; it stays green on main and after 135a.
//
// #270 (PR 270-0, tests only): AI2 gains one doctoring, 26, so twenty-six in
// all: a file listed `session_opened` is one of openSession's gate files, and
// another app page importing it is still a rule i problem. It stays green on
// main and after 270a.
//
// A doctoring changes a copy of the tree or of the inventory in memory.
// Nothing is written to disk. A doctoring that edits an existing file throws
// when that file isn't in the tree, so a rename can't make a case pass
// without testing anything.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/* ─── Doctoring ────────────────────────────────────────────────────────── */

const mustHave = (tree: Tree, file: string) => {
  if (!(file in tree)) throw new Error(`doctoring: ${file} is not in the tree`);
};
const mustLack = (tree: Tree, file: string) => {
  if (file in tree) throw new Error(`doctoring: ${file} is already in the tree`);
};

/** The tree with a new file. */
function withNewFile(tree: Tree, file: string, text: string): Tree {
  mustLack(tree, file);
  return { ...tree, [file]: text };
}

/** The tree with `text` added at the end of an existing file. */
function appended(tree: Tree, file: string, text: string): Tree {
  mustHave(tree, file);
  return { ...tree, [file]: `${tree[file]}\n${text}\n` };
}

/** The tree with `text` added at the start of an existing file. */
function prepended(tree: Tree, file: string, text: string): Tree {
  mustHave(tree, file);
  return { ...tree, [file]: `${text}\n${tree[file]}` };
}

/** The tree without an existing file. */
function without(tree: Tree, file: string): Tree {
  mustHave(tree, file);
  const rest = { ...tree };
  delete rest[file];
  return rest;
}

const withHandler = (inventory: Inventory, key: string, cls: AuditClass): Inventory => ({
  ...inventory,
  handlers: { ...inventory.handlers, [key]: cls },
});
const withFileClass = (inventory: Inventory, file: string, cls: AuditClass): Inventory => ({
  ...inventory,
  files: { ...inventory.files, [file]: cls },
});
const withOtherServerModule = (inventory: Inventory, file: string): Inventory => ({
  ...inventory,
  otherServerModules: [...inventory.otherServerModules, file],
});

/* ─── The doctored files ───────────────────────────────────────────────── */

const EXPORTS_ROUTE = "app/api/exports/route.ts";
const EXPORTS_ROUTE_TEXT = `import { listSessions } from "@/lib/server/db";

export async function GET() {
  return Response.json({ sessions: await listSessions("c1") });
}
`;

const SESSION_ROUTE = "app/api/sessions/[id]/route.ts";
const DELETE_HANDLER = `export async function DELETE() {
  return new Response(null, { status: 204 });
}`;

const REPORTS_PAGE = "app/(clinic)/reports/page.tsx";
const REPORTS_PAGE_TEXT = `import { getSession } from "@/lib/server/db";

export default async function ReportsPage() {
  return String((await getSession("c1", "s1"))?.id ?? "");
}
`;

const ACTIONS = "components/x/actions.ts";
const ACTIONS_TEXT = `"use server";

export async function act() {}
`;

const DB = "lib/server/db.ts";

const SUMMARY = "lib/server/summary.ts";
const SUMMARY_TEXT = `import { listSessions } from "./db";

export const sessionCount = async (clinicId: string) => (await listSessions(clinicId)).length;
`;

const STT_ROUTE = "app/api/stt/route.ts";
const PATIENTS_ROUTE = "app/api/patients/route.ts";
const DASHBOARD_ROUTE = "app/api/dashboard/route.ts";
const PATIENT_ROUTE = "app/api/patients/[id]/route.ts";

const HANDOUT_PAGE = "app/h/[token]/page.tsx";

const UI_FILE = "components/ui/x.tsx";
const UI_FILE_TEXT = `import { listPatients } from "@/lib/server/db";

export const load = listPatients;
`;

const JS_ROUTE = "app/api/exports/route.js";
const BARE_HANDLER = `export async function GET() {
  return new Response("ok");
}
`;

const PROXY = "proxy.ts";
const INSTRUMENTATION = "instrumentation.ts";
const SRC_ROUTE = "src/app/api/x/route.ts";

describe("the audit inventory: every route and server page is classified (#111)", () => {
  it("AI1: the inventory matches the filesystem and the imports: every handler, every other file under app/, every db.ts export and every lib/server module is listed, and the recorded handlers go through their gates", () => {
    // Done-when 3. On main the problems are rule d's, rule i's and rule j's,
    // and no other: the three gates aren't exported or imported yet, the
    // sessions route still imports listSessions, and db.ts holds no insert.
    expect(auditProblems(readTree(ROOT), INVENTORY)).toEqual([]);
  });

  it("AI2: each of twenty-six kinds of drift, applied to the real tree or inventory, adds exactly its named problems", () => {
    // Done-when 3's negative case. Green on main by design.
    const tree = readTree(ROOT);
    const own = auditProblems(tree, INVENTORY);
    /** The problems a doctored tree and inventory have beyond the real tree's own. */
    const added = (doctored: Tree, inventory: Inventory = INVENTORY) =>
      auditProblems(doctored, inventory).filter((p) => !own.includes(p));

    const withExportsRoute = withNewFile(tree, EXPORTS_ROUTE, EXPORTS_ROUTE_TEXT);
    const withReportsPage = withNewFile(tree, REPORTS_PAGE, REPORTS_PAGE_TEXT);
    const withSummary = withNewFile(tree, SUMMARY, SUMMARY_TEXT);

    expect({
      "1. a new route with a GET importing listSessions": added(withExportsRoute),
      "2. the same, listed none": added(withExportsRoute, withHandler(INVENTORY, "GET /api/exports", "none")),
      "3. a DELETE handler added to the session route": added(appended(tree, SESSION_ROUTE, DELETE_HANDLER)),
      "4. a new server page importing getSession": added(withReportsPage),
      "5. the same, listed none": added(withReportsPage, withFileClass(INVENTORY, REPORTS_PAGE, "none")),
      "5. the same, listed client": added(withReportsPage, withFileClass(INVENTORY, REPORTS_PAGE, "client")),
      '6. a new file under components/ starting with "use server"': added(withNewFile(tree, ACTIONS, ACTIONS_TEXT)),
      "7. a new exported function in db.ts": added(appended(tree, DB, "export async function exportEverything() {}")),
      "8. a new lib/server module importing listSessions": added(withSummary),
      "8. the same, listed as other": added(withSummary, withOtherServerModule(INVENTORY, SUMMARY)),
      "9. the stt route removed": added(without(tree, STT_ROUTE)),
      "10. a namespace import of db.ts in the existing patients route": added(
        prepended(tree, PATIENTS_ROUTE, 'import * as db from "@/lib/server/db";'),
      ),
      "11. the table named in a route file": added(appended(tree, DASHBOARD_ROUTE, 'const AUDIT_QUERY = "SELECT * FROM audit_events";')),
      "12. a component importing db.ts": added(withNewFile(tree, UI_FILE, UI_FILE_TEXT)),
      "13. an export list in db.ts": added(appended(tree, DB, "export { listSessions as everything };")),
      "14. a new route.js with a GET": added(withNewFile(tree, JS_ROUTE, BARE_HANDLER)),
      "15. proxy.ts importing listSessions": added(prepended(tree, PROXY, 'import { listSessions } from "@/lib/server/db";')),
      "16. a new route under src/": added(withNewFile(tree, SRC_ROUTE, BARE_HANDLER)),
      "17. an UPDATE patients statement in db.ts": added(appended(tree, DB, 'const Q = "UPDATE patients SET name = $1";')),
      "18. a fourth UPDATE sessions statement in db.ts": added(appended(tree, DB, 'const Q = "UPDATE sessions SET step = 0 WHERE id = $1";')),
      "19. the dashboard route importing finishSession": added(
        prepended(tree, DASHBOARD_ROUTE, 'import { finishSession } from "@/lib/server/db";'),
      ),
      "20. a DELETE FROM sessions statement in the dashboard route": added(
        appended(tree, DASHBOARD_ROUTE, 'const Q = "DELETE FROM sessions WHERE id = $1";'),
      ),
      "21. two FROM audit_events statements appended to db.ts": added(
        appended(tree, DB, 'const Q1 = "SELECT 1 FROM audit_events"; const Q2 = "SELECT 2 FROM audit_events";'),
      ),
      "22. the patient route importing openPatientAudit": added(
        prepended(tree, PATIENT_ROUTE, 'import { openPatientAudit } from "@/lib/server/db";'),
      ),
      "23. instrumentation.ts importing listSessions": added(
        prepended(tree, INSTRUMENTATION, 'import { listSessions } from "@/lib/server/db";'),
      ),
      "24. proxy.ts importing the payments module": added(prepended(tree, PROXY, 'import { paymentProvider } from "@/lib/server/payments";')),
      "25. instrumentation.ts importing the fake directly": added(
        prepended(tree, INSTRUMENTATION, 'import { createFakeProvider } from "./lib/server/payments/fake";'),
      ),
      "26. another app page importing openSession": added(
        appended(tree, HANDOUT_PAGE, 'import { openSession } from "@/lib/server/db";'),
      ),
    }).toEqual({
      "1. a new route with a GET importing listSessions": ["rule a: unlisted handler: GET /api/exports"],
      "2. the same, listed none": ["rule f: listed none but imports a patient source: GET /api/exports imports listSessions"],
      "3. a DELETE handler added to the session route": ["rule a: unlisted handler: DELETE /api/sessions/x"],
      "4. a new server page importing getSession": [`rule b: unlisted file: ${REPORTS_PAGE}`],
      "5. the same, listed none": [`rule f: listed none but imports a patient source: ${REPORTS_PAGE} imports getSession`],
      "5. the same, listed client": [
        `rule c: not a client file: ${REPORTS_PAGE}`,
        `rule f: listed client but imports a patient source: ${REPORTS_PAGE} imports getSession`,
      ],
      '6. a new file under components/ starting with "use server"': [`rule h: server action: ${ACTIONS}`],
      "7. a new exported function in db.ts": ["rule d: unclassified db export: exportEverything"],
      "8. a new lib/server module importing listSessions": [`rule e: unlisted server module: ${SUMMARY}`],
      "8. the same, listed as other": [`rule e: imports patient data: ${SUMMARY} imports listSessions`],
      "9. the stt route removed": ["rule a: stale handler: GET /api/stt"],
      "10. a namespace import of db.ts in the existing patients route": [
        `rule g: unanalysable import: ${PATIENTS_ROUTE} has a namespace import of lib/server/db`,
      ],
      "11. the table named in a route file": [`rule j: audit_events named outside ${DB}: ${DASHBOARD_ROUTE}`],
      "12. a component importing db.ts": [`rule h: server code imported outside app/: ${UI_FILE} imports lib/server/db`],
      "13. an export list in db.ts": [`rule d: unsupported export in ${DB}: export { listSessions as everything };`],
      "14. a new route.js with a GET": [`rule b: script file under app/ that isn't .ts or .tsx: ${JS_ROUTE}`],
      "15. proxy.ts importing listSessions": [`rule h: root file imports server code: ${PROXY} imports lib/server/db`],
      "16. a new route under src/": [`rule h: file under src/: ${SRC_ROUTE}`],
      "17. an UPDATE patients statement in db.ts": [`rule k: UPDATE patients occurs 1 time in ${DB}, not 0`],
      "18. a fourth UPDATE sessions statement in db.ts": [`rule k: UPDATE sessions occurs 4 times in ${DB}, not 3`],
      "19. the dashboard route importing finishSession": [`rule i: finishSession imported by another file under app/: ${DASHBOARD_ROUTE}`],
      "20. a DELETE FROM sessions statement in the dashboard route": [`rule k: DELETE FROM sessions written outside ${DB}: ${DASHBOARD_ROUTE}`],
      "21. two FROM audit_events statements appended to db.ts": [`rule j: FROM audit_events occurs more than once in ${DB}`],
      "22. the patient route importing openPatientAudit": [`rule i: openPatientAudit imported by another file under app/: ${PATIENT_ROUTE}`],
      "23. instrumentation.ts importing listSessions": [`rule h: root file imports server code: ${INSTRUMENTATION} imports lib/server/db`],
      "24. proxy.ts importing the payments module": [`rule h: root file imports server code: ${PROXY} imports lib/server/payments`],
      "25. instrumentation.ts importing the fake directly": [
        `rule h: root file imports server code: ${INSTRUMENTATION} imports lib/server/payments/fake`,
      ],
      "26. another app page importing openSession": [`rule i: openSession imported by another file under app/: ${HANDOUT_PAGE}`],
    });
  });
});
