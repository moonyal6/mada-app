import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T18 of #144 (Report allowance per plan), part 144b-0: the unit test of the
// report-allowance copy and helpers, written before the implementation, in a
// separate session, from the approved spec (v2). PR 144b-0 ships it with no
// app code, so it is red on main by design, until 144b merges. No database
// and no server.
//
// What it does on main: lib/reportAllowance.ts doesn't exist, so its dynamic
// import rejects, and lib/subscription.ts has none of REPORTS_TITLE,
// REPORTS_LABEL and reportsUsedText. Every difference is reported at once.
//
// The modules are imported by a computed path, so `tsc` doesn't resolve them
// and typecheck stays green on main. The Arabic strings are copied from the
// spec byte for byte, as literal characters, and compared with `===`.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ALLOWANCE_MODULE = path.join(ROOT, "lib", "reportAllowance.ts");
const SUBSCRIPTION_MODULE = path.join(ROOT, "lib", "subscription.ts");

// The spec's REPORT_ALLOWANCE_USED, REPORTS_TITLE and REPORTS_LABEL.
const REPORT_ALLOWANCE_USED =
  "نفد عدد التقارير المتاح في خطة العيادة لهذه الفترة. يبدأ العد من جديد مع الفترة القادمة، ويمكن لمالك العيادة تغيير الخطة من صفحة الاشتراك.";
const REPORTS_TITLE = "التقارير";
const REPORTS_LABEL = "التقارير المولدة في هذه الفترة";

type Mod = Record<string, unknown>;

/** The module's exports, or `{}` and the import's error message. */
async function load(file: string): Promise<{ mod: Mod; error: string | null }> {
  try {
    return { mod: (await import(/* @vite-ignore */ file)) as Mod, error: null };
  } catch (e) {
    return { mod: {}, error: (e as Error).message.split("\n")[0] };
  }
}

/** `fn(...args)`, or a marker when `fn` isn't a function. */
function apply(fn: unknown, ...args: unknown[]): unknown {
  return typeof fn === "function" ? (fn as (...a: unknown[]) => unknown)(...args) : "<not a function>";
}

describe("#144 report allowance, the copy and helpers (144b-0)", () => {
  it("T18: lib/reportAllowance.ts exports the code, the sentence and isReportAllowanceUsed, and lib/subscription.ts the reports title, label and reportsUsedText, byte for byte", async () => {
    // On main the first module doesn't exist and the second lacks the three exports.
    const allowance = await load(ALLOWANCE_MODULE);
    const subscription = await load(SUBSCRIPTION_MODULE);
    const is = allowance.mod.isReportAllowanceUsed;
    const used = subscription.mod.reportsUsedText;

    const seen = {
      "import lib/reportAllowance.ts": allowance.error,
      "import lib/subscription.ts": subscription.error,
      REPORT_ALLOWANCE_CODE: allowance.mod.REPORT_ALLOWANCE_CODE,
      "REPORT_ALLOWANCE_USED is the spec's sentence": allowance.mod.REPORT_ALLOWANCE_USED === REPORT_ALLOWANCE_USED,
      "isReportAllowanceUsed({status:403, code:report_allowance_used})": apply(is, { status: 403, code: "report_allowance_used" }),
      "isReportAllowanceUsed({status:403, code:clinic_read_only})": apply(is, { status: 403, code: "clinic_read_only" }),
      "isReportAllowanceUsed({status:429, code:report_allowance_used})": apply(is, { status: 429, code: "report_allowance_used" }),
      "isReportAllowanceUsed(null)": apply(is, null),
      "isReportAllowanceUsed(a string)": apply(is, "report_allowance_used"),
      "reportsUsedText(2, 3)": apply(used, 2, 3),
      "reportsUsedText(0, 30)": apply(used, 0, 30),
      "REPORTS_TITLE is the spec's text": subscription.mod.REPORTS_TITLE === REPORTS_TITLE,
      "REPORTS_LABEL is the spec's text": subscription.mod.REPORTS_LABEL === REPORTS_LABEL,
    };
    expect(seen).toEqual({
      "import lib/reportAllowance.ts": null,
      "import lib/subscription.ts": null,
      REPORT_ALLOWANCE_CODE: "report_allowance_used",
      "REPORT_ALLOWANCE_USED is the spec's sentence": true,
      "isReportAllowanceUsed({status:403, code:report_allowance_used})": true,
      "isReportAllowanceUsed({status:403, code:clinic_read_only})": false,
      "isReportAllowanceUsed({status:429, code:report_allowance_used})": false,
      "isReportAllowanceUsed(null)": false,
      "isReportAllowanceUsed(a string)": false,
      "reportsUsedText(2, 3)": "٢ من ٣",
      "reportsUsedText(0, 30)": "٠ من ٣٠",
      "REPORTS_TITLE is the spec's text": true,
      "REPORTS_LABEL is the spec's text": true,
    });
  });
});
