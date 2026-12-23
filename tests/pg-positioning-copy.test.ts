import { describe, expect, it } from "vitest";
import { SERVER_START_MS, migrate, signIn, withServerOnFreshDb } from "./pg/harness.mjs";

// T3 of #263 (Describe Mada as a layer beside the clinic's system), through
// `next start` on a fresh database, written before the implementation, in a
// separate session, from the approved spec (v2). PR 263-0 ships it with no app
// code, so it is red on main by design, until 263a merges.
//
// What it does on main: the served /dashboard has the old title in <title>
// and the old tagline in the sidebar, carries "نسخة تجريبية", and lacks the
// new title and tagline.
//
// String containment only; the chip is not parsed. The test imports no app
// code: everything goes through HTTP and SQL.

// Change here if the owner picks the alternative.
const NEW_TITLE = "مدى — طبقة ذكية بجانب نظام العيادة";
// Change here if the owner picks the alternative.
const NEW_TAGLINE = "طبقة ذكية بجانب نظام العيادة";

const TIMEOUT = SERVER_START_MS + 120_000;

describe("the served positioning copy (#263)", () => {
  it(
    "T3: a signed-in GET /dashboard has the new title in <title> and the new tagline, and neither old string, and no chip",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        await migrate(server.base);
        const o1 = await signIn(server.base, db, { clinicId: "c1", role: "owner" });
        const res = await fetch(server.base + "/dashboard", {
          headers: { cookie: o1.cookie },
          redirect: "manual",
          signal: AbortSignal.timeout(20_000),
        });
        const html = await res.text();
        const title = /<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? "";
        expect(
          {
            status: res.status,
            title,
            tagline: html.includes(NEW_TAGLINE),
            "old name": html.includes("نظام إدارة العيادة"),
            "old chip text": html.includes("نسخة تجريبية"),
            "chip element": html.includes(">نسخة تجريبية<"),
          },
          "GET /dashboard",
        ).toEqual({
          status: 200,
          title: NEW_TITLE,
          tagline: true,
          "old name": false,
          "old chip text": false,
          "chip element": false,
        });
      }),
    TIMEOUT,
  );
});
