import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// T1, T2, T4, T5 and T6 of #263 (Describe Mada as a layer beside the clinic's
// system), written before the implementation, in a separate session, from the
// approved spec (v2). PR 263-0 ships them with no app code, so T1 and T2 are
// red on main by design, until 263a merges; T4, T5 and T6 are guards and are
// green on main. No database and no server. T3 is in
// pg-positioning-copy.test.ts.
//
// What each does on main:
//  - T1: app/layout.tsx and ClinicShell.tsx still contain "نظام إدارة العيادة",
//    and ClinicShell.tsx still contains "نسخة تجريبية".
//  - T2: the title and the sidebar tagline are the old text, so the exact
//    match against the new text fails.

// Change here if the owner picks the alternative.
const NEW_TITLE = "مدى — طبقة ذكية بجانب نظام العيادة";
// Change here if the owner picks the alternative.
const NEW_TAGLINE = "طبقة ذكية بجانب نظام العيادة";

const OLD_PHRASES = ["نظام إدارة العيادة", "نسخة تجريبية"];

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Every .ts/.tsx file under a directory, relative to the repo root. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.tsx?$/.test(entry.name)) out.push(rel);
  }
  return out;
}

describe("the positioning copy (#263)", () => {
  it('T1: "نظام إدارة العيادة" and "نسخة تجريبية" appear in no .ts or .tsx file under app/, components/ or lib/', () => {
    const files = ["app", "components", "lib"].flatMap(sourceFiles);
    expect(files.length, "fixture: the scan finds source files").toBeGreaterThan(20);
    const hits: string[] = [];
    for (const file of files) {
      const text = read(file);
      for (const phrase of OLD_PHRASES) if (text.includes(phrase)) hits.push(`${file}: ${phrase}`);
    }
    expect(hits).toEqual([]);
  });

  it("T2: app/layout.tsx has the new title as metadata.title and ClinicShell.tsx has the new tagline in the sidebar <small>", () => {
    const layout = read("app/layout.tsx");
    expect(layout, "metadata.title").toMatch(
      new RegExp(`export const metadata[\\s\\S]*?\\btitle:\\s*"${NEW_TITLE}"`),
    );
    const shell = read("components/layout/ClinicShell.tsx");
    expect(shell, "the sidebar tagline").toMatch(new RegExp(`<small>\\s*${NEW_TAGLINE}\\s*</small>`));
  });

  it("T4: the real trial and subscription strings still exist in lib/trial.ts and lib/subscription.ts", () => {
    const trial = read("lib/trial.ts");
    const subscription = read("lib/subscription.ts");
    expect(
      {
        "TRIAL_ENDED": /export const TRIAL_ENDED\s*=/.test(trial),
        "trialText": /export function trialText\(/.test(trial),
        "trial.ts says تجريبية": trial.includes("الفترة التجريبية"),
        "فترة تجريبية": subscription.includes("فترة تجريبية"),
        "الفترة التجريبية مجانية": subscription.includes("الفترة التجريبية مجانية"),
      },
      "present",
    ).toEqual({
      "TRIAL_ENDED": true,
      "trialText": true,
      "trial.ts says تجريبية": true,
      "فترة تجريبية": true,
      "الفترة التجريبية مجانية": true,
    });
  });

  it("T5: the metadata titles of signin, signout and the handout, and the <title> of global-error, are unchanged", () => {
    const titleOf = (rel: string) => /\btitle:\s*"([^"]*)"/.exec(read(rel))?.[1];
    expect({
      signin: titleOf("app/signin/page.tsx"),
      signout: titleOf("app/signout/page.tsx"),
      handout: titleOf("app/h/[token]/page.tsx"),
      globalError: /<title>([^<]*)<\/title>/.exec(read("app/global-error.tsx"))?.[1],
    }).toEqual({
      signin: "مدى — تسجيل الدخول",
      signout: "مدى — تسجيل الخروج",
      handout: "نشرة البرنامج المنزلي", // #269 (PR 269-0): D9, no Mada text in link previews; red until 269a merges
      globalError: "حدث خطأ — مدى",
    });
  });

  it("T6: no page title, subtitle or nav label mentions appointments, billing or stock, except the subscription subtitle", () => {
    const shell = read("components/layout/ClinicShell.tsx");
    const subtitleBlock = /const SUBTITLE[^=]*=\s*\{([\s\S]*?)\n\};/.exec(shell)?.[1] ?? "";
    const subtitles = [...subtitleBlock.matchAll(/^\s*(\w+):\s*"([^"]*)"/gm)].map((m) => ({ key: m[1], text: m[2] }));
    const labels = [...shell.matchAll(/\blabel:\s*"([^"]*)"/g)].map((m) => m[1]);
    const titles = sourceFiles("app").flatMap((file) => {
      const text = read(file);
      const meta = /export const metadata[\s\S]*?\btitle:\s*"([^"]*)"/.exec(text);
      return meta ? [{ file, text: meta[1] }] : [];
    });

    // #267 (PR 267-0b): seven since the clinic settings screen. Red on main until 267a merges, by design.
    // #276 (PR 276-0): eight since the impact screen. Red on main until 276a merges, by design.
    expect(subtitles.length, "fixture: SUBTITLE has its eight entries").toBe(8);
    expect(labels.length, "fixture: the shell has its nav labels").toBeGreaterThanOrEqual(6);
    expect(titles.length, "fixture: the metadata titles under app/").toBeGreaterThanOrEqual(4);

    const WORDS = ["مواعيد", "المواعيد", "مخزون", "المخزون", "فواتير", "الفواتير"];
    const SUBSCRIPTION_SUBTITLE = "الخطة والمقاعد وفواتير الاشتراك";
    const hits: string[] = [];
    const check = (where: string, text: string) => {
      if (text === SUBSCRIPTION_SUBTITLE) return;
      for (const w of WORDS) if (text.includes(w)) hits.push(`${where}: ${w} in "${text}"`);
    };
    for (const s of subtitles) check(`SUBTITLE.${s.key}`, s.text);
    for (const l of labels) check("nav label", l);
    for (const t of titles) check(`metadata.title of ${t.file}`, t.text);
    expect(hits).toEqual([]);
  });
});
