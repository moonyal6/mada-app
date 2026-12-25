import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { INVENTORY, readTree } from "./audit-inventory";
import { READ_ONLY, readOnlyProblems, type ReadOnlyClass, type Tree } from "./read-only-inventory";

// RI1 and RI2 of #131 (read-only mode), written before the implementation, in
// a separate session, from the approved spec (v3). PR 131-0 ships them with no
// app code. No database and no server: the source tree is read as text.
//
//  - RI1: the handlers' read-only classes in tests/read-only-inventory.ts
//    match the real tree. Red on main by design, until 131a merges, with
//    exactly 11 problems, all rule r2, one per refused handler, each naming
//    what is missing (the import of refuseIfReadOnly from
//    @/lib/server/clinic and the call to it).
//  - RI2: the checker on small synthetic trees. Green on main and after.
//
// #137 (PR 137-0, tests only): RI1's route-file count goes 33 to 34 for the
// owner's invoice download, `GET /api/subscription/invoices/x`, class `read`.
// RI1 is red on main by design, until 137a merges: the tree has 33 route
// files, not 34 ("route files read" fails first). RI2 stays green.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("the read-only inventory (#131)", () => {
  it("RI1: every handler has a written class, each refused handler imports and calls refuseIfReadOnly, and no other handler or route file does", () => {
    const tree = readTree(ROOT);
    expect(Object.keys(tree).filter((f) => /^app\/api\/(?:.*\/)?route\.ts$/.test(f)).length, "route files read").toBe(45); // #275 (PR 275-0): was 44, one more route file (impact). Red until 275a merges. #271 (PR 271-0): was 42, two more route files (auth/signup and auth/signup/code). Red until 271a merges. #269 (PR 269-0): was 41, one more route file (handout/[token]/logo). Red until 269a merges. #268 (PR 268-0): was 40, one more route file (clinic/logo). Red until 268a merges. #267 (PR 267-0): was 39, one more route file (clinic/profile). Red until 267a merges. #265 (PR 265b-0): was 38, one more route file (audio/cleanup). Red until 265b merges. #262 (PR 262-0): was 44, six route files gone (appointments, appointments/[id], invoices, invoices/[id], inventory, inventory/[id]). Red until 262a merges. #142 (PR 142c-0): was 42, two more route files (subscription/cancel and subscription/cancel/undo). Red until 142c merges. #141 (PR 141c-0): was 40, two more route files (subscription/change and subscription/change/undo). Red until 141c merges. #140 (PR 140c-0): was 39, one more route file (subscription/pay). Red until 140c merges. #138 (PR 138b-0): was 34; four new route files. #139 (PR 139b-0): was 38, one more route file (renewals). Red until 139b merges.
    expect(readOnlyProblems(tree, READ_ONLY, Object.keys(INVENTORY.handlers))).toEqual([]);
  });

  describe("RI2: the checker on synthetic trees", () => {
    const IMPORT = `import { refuseIfReadOnly, currentClinicId } from "@/lib/server/clinic";`;
    const CALL = `const refused = await refuseIfReadOnly("c1"); if (refused) return refused;`;
    const route = (body: string) => `${IMPORT}\n${body}\n`;

    const keysOf = (map: Record<string, ReadOnlyClass>) => Object.keys(map);
    const run = (tree: Tree, map: Record<string, ReadOnlyClass>, handlerKeys = keysOf(map)) =>
      readOnlyProblems(tree, map, handlerKeys);

    const GOOD: Tree = {
      "app/api/things/route.ts": route(`export async function POST() { ${CALL} return Response.json({}); }`),
      "app/api/things/[id]/route.ts": `export async function GET() { return Response.json({}); }\n`,
    };
    const GOOD_MAP: Record<string, ReadOnlyClass> = { "POST /api/things": "refused", "GET /api/things/x": "read" };

    it("(g) a clean tree has no problems", () => {
      expect(run(GOOD, GOOD_MAP)).toEqual([]);
    });

    it("(g) a clean tree that exports through `export { h as POST }` has no problems", () => {
      const tree: Tree = {
        "app/api/things/route.ts": route(`async function h() { ${CALL} return Response.json({}); }\nexport { h as POST };`),
      };
      expect(run(tree, { "POST /api/things": "refused" })).toEqual([]);
    });

    it("(a) a refused handler without the call is an r2 problem naming the call", () => {
      const tree: Tree = {
        ...GOOD,
        "app/api/things/route.ts": route(`export async function POST() { return Response.json({}); }`),
      };
      const problems = run(tree, GOOD_MAP);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^r2: POST \/api\/things \(app\/api\/things\/route\.ts\) /);
      expect(problems[0]).toContain("a call to refuseIfReadOnly");
      expect(problems[0]).not.toContain("the import of");
    });

    it("(a) a refused handler with neither the import nor the call is one r2 problem naming both", () => {
      const tree: Tree = {
        ...GOOD,
        "app/api/things/route.ts": `export async function POST() { return Response.json({}); }\n`,
      };
      const problems = run(tree, GOOD_MAP);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^r2: POST \/api\/things /);
      expect(problems[0]).toContain("the import of refuseIfReadOnly");
      expect(problems[0]).toContain("a call to refuseIfReadOnly");
    });

    it("(b) the name only in a comment is an r2 problem", () => {
      const tree: Tree = {
        ...GOOD,
        "app/api/things/route.ts": route(`export async function POST() {\n  // await refuseIfReadOnly("c1");\n  return Response.json({});\n}`),
      };
      const problems = run(tree, GOOD_MAP);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^r2: POST \/api\/things /);
    });

    it("(c) an open-write handler that calls it is an r3 problem", () => {
      const tree: Tree = {
        ...GOOD,
        "app/api/things/route.ts": route(`export async function POST() { ${CALL} return Response.json({}); }`),
      };
      const problems = run(tree, { "POST /api/things": "open-write", "GET /api/things/x": "read" });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^r3: POST \/api\/things \(app\/api\/things\/route\.ts\) /);
    });

    it("(c) a route file with no refused handler that only imports the name is an r3 problem", () => {
      const tree: Tree = {
        ...GOOD,
        "app/api/things/[id]/route.ts": route(`export async function GET() { return Response.json({}); }`),
      };
      const problems = run(tree, GOOD_MAP);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^r3: app\/api\/things\/\[id\]\/route\.ts /);
    });

    it("(d) a route file not in the map is an r1 unlisted problem", () => {
      const tree: Tree = {
        ...GOOD,
        "app/api/other/route.ts": `export async function GET() { return Response.json({}); }\n`,
      };
      expect(run(tree, GOOD_MAP, [...keysOf(GOOD_MAP), "GET /api/other"])).toEqual(["r1: unlisted handler: GET /api/other"]);
    });

    it("(e) a map key with no handler is an r1 stale problem", () => {
      const map: Record<string, ReadOnlyClass> = { ...GOOD_MAP, "GET /api/gone": "read" };
      expect(run(GOOD, map, keysOf(GOOD_MAP))).toEqual(["r1: stale key: GET /api/gone"]);
    });

    it("(f) a mixed file whose GET calls it is an r3 problem for the GET only", () => {
      const tree: Tree = {
        "app/api/mixed/route.ts": route(
          `export async function GET() { ${CALL} return Response.json({}); }\nexport async function POST() { ${CALL} return Response.json({}); }`,
        ),
      };
      const problems = run(tree, { "GET /api/mixed": "read", "POST /api/mixed": "refused" });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^r3: GET \/api\/mixed /);
    });
  });
});
