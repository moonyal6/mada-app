import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T8 of #262 (Remove the appointments, billing and inventory screens), the
// static checks, written before the implementation, in a separate session,
// from the approved spec. PR 262-0 ships it with no app code, so it is red on
// main by design, until 262a merges: on main all eleven files exist, db.ts
// exports the nine functions, amount.ts defines parseAmount, and CLAUDE.md
// and the README still carry the lines.
//
// It starts no server and reads source and docs as text. The README's lines
// are wrapped, so every text is read with its white space collapsed to single
// spaces before a phrase is looked for.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const flat = (f: string) => read(f).replace(/\s+/g, " ");

const REMOVED_FILES = [
  "app/(clinic)/appointments/page.tsx",
  "app/(clinic)/billing/page.tsx",
  "app/(clinic)/inventory/page.tsx",
  "app/api/appointments/route.ts",
  "app/api/appointments/[id]/route.ts",
  "app/api/invoices/route.ts",
  "app/api/invoices/[id]/route.ts",
  "app/api/inventory/route.ts",
  "app/api/inventory/[id]/route.ts",
  "components/forms/AppointmentForm.tsx",
  "components/forms/InvoiceForm.tsx",
];

const REMOVED_EXPORTS = [
  "listAppointments",
  "createAppointment",
  "setAppointmentStatus",
  "listInvoices",
  "createInvoice",
  "markInvoicePaid",
  "listInventory",
  "createInventoryItem",
  "adjustInventory",
];

/** The README phrases the spec removes or rewrites, as they read with white space collapsed. */
const README_GONE = [
  "re-fetch after a new appointment or invoice",
  "appointments, sessions, invoices and adherence",
  "recordings, appointments, invoices and the handout's logs",
  "The appointments and invoices routes",
  "no invoice is created",
  "are migrated as-is onto the database",
];

describe("the removed screens, routes and functions are gone from the code and the docs (#262)", () => {
  it("T8: the eleven files are absent, db.ts exports none of the nine functions but exportClinic still reads the three tables, amount.ts has amountFromDb and no parseAmount, and the CLAUDE.md and README lines are gone while subscription_invoices is still named", () => {
    expect(
      REMOVED_FILES.filter((f) => existsSync(path.join(ROOT, f))),
      "files that still exist",
    ).toEqual([]);

    const db = read("lib/server/db.ts");
    const exported = (name: string) =>
      new RegExp(
        `export\\s+(?:async\\s+)?function\\s+${name}\\b|export\\s+(?:const|let|var)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`,
      ).test(db);
    expect(
      REMOVED_EXPORTS.filter(exported),
      "lib/server/db.ts exports of the nine removed functions",
    ).toEqual([]);

    const start = db.indexOf("export async function exportClinic");
    expect(start, "lib/server/db.ts defines exportClinic").toBeGreaterThanOrEqual(0);
    const next = db.indexOf("\nexport ", start + 1);
    const exportClinic = db.slice(start, next === -1 ? undefined : next);
    expect(
      ["FROM invoices", "FROM appointments", "FROM inventory"].filter((q) => !exportClinic.includes(q)),
      "tables exportClinic no longer reads",
    ).toEqual([]);

    const amount = read("lib/amount.ts");
    expect(/\bamountFromDb\b/.test(amount), "lib/amount.ts has amountFromDb").toBe(true);
    expect(/\bparseAmount\b/.test(amount), "lib/amount.ts mentions parseAmount").toBe(false);

    expect(flat("CLAUDE.md").includes("Billing, inventory and appointments screens"), "CLAUDE.md still has the bullet").toBe(false);
    const readme = flat("README.md");
    expect(
      README_GONE.filter((p) => readme.includes(p)),
      "README phrases still present",
    ).toEqual([]);
    expect(readme.includes("subscription_invoices"), "README still names subscription_invoices").toBe(true);
  });
});
