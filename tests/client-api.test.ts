import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

// T1-T11 and T25 of #68 (send a signed-out user to /signin on the next
// click), written before the implementation, in a separate session, from the
// approved spec (v3). PR 68-0 ships them with no app code, so T1-T3, T8-T11
// and T25 are red on main by design, until 68a merges. T4-T7 are controls
// and green on main.
//
// What each red one does on main:
//  - T1-T3: `window.location.assign` is never called and the calls reject.
//  - T8-T10: `holdSignInRedirect`, `apiFetch` and `isSignedOut` aren't
//    exported.
//  - T11: lib/voice/recorder.ts has two raw `fetch(` calls.
//  - T25: lib/api.ts registers no `pageshow` listener.
//
// lib/api.ts is a client module with no `server-only`, so it is imported
// directly (D11), but dynamically, after `vi.resetModules()` and after the
// globals are stubbed: the module may register its `pageshow` listener at
// import. It is cast through `unknown` to a local interface, so the
// typecheck stays green on main, where the new exports don't exist yet.
//
// `window` is a stub: `{ location: { assign }, addEventListener }`. `fetch`
// is a stub that answers each call with a fresh `Response`.

const ROOT = fileURLToPath(new URL("..", import.meta.url));

type ApiErrorLike = Error & { status: number; code: string };

/** What #68 asks of lib/api.ts. On main only ApiError, apiGet and apiSend exist. */
type ApiModule = {
  ApiError: new (status: number, code: string) => ApiErrorLike;
  apiGet: <T = unknown>(url: string) => Promise<T>;
  apiSend: <T = unknown>(url: string, method: "POST" | "PATCH" | "PUT" | "DELETE", body?: unknown) => Promise<T>;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  isSignedOut: (res: Response) => Promise<boolean>;
  holdSignInRedirect: () => () => void;
};

type WindowStub = {
  location: { assign: Mock<(url: string) => void> };
  addEventListener: Mock<(type: string, handler: (e: { persisted: boolean }) => void) => void>;
};

type Answer = (url: string, init?: RequestInit) => Response | Promise<Response>;

let win: WindowStub;
let fetchMock: Mock<(url: string, init?: RequestInit) => Promise<Response>>;
/** What the fetch stub answers; tests may swap it. */
let answer: Answer;

/** Stubs `window` and `fetch`, then imports a fresh lib/api.ts. */
async function load(first: Answer): Promise<ApiModule> {
  vi.resetModules();
  answer = first;
  win = { location: { assign: vi.fn() }, addEventListener: vi.fn() };
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => answer(url, init));
  vi.stubGlobal("window", win);
  vi.stubGlobal("fetch", fetchMock);
  return (await import("@/lib/api")) as unknown as ApiModule;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const signedOut = () => json(401, { error: "signed_out" });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Settled = { resolved: boolean; rejected: boolean; value: unknown; error: unknown };

/** Flags that say whether `p` has settled, and how. */
function watch(p: Promise<unknown>): Settled {
  const s: Settled = { resolved: false, rejected: false, value: undefined, error: undefined };
  p.then(
    (v) => {
      s.resolved = true;
      s.value = v;
    },
    (e) => {
      s.rejected = true;
      s.error = e;
    },
  );
  return s;
}

const describeSettled = (s: Settled) =>
  s.resolved ? `resolved with ${JSON.stringify(s.value)}` : s.rejected ? `rejected with ${String(s.error)}` : "pending";

/** The rejection of `p`, or a failure if it resolves. */
async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  try {
    const v = await p;
    throw new Error(`expected a rejection, got ${JSON.stringify(v)}`);
  } catch (e) {
    return e;
  }
}

describe("#68 lib/api.ts: a signed_out answer sends the browser to /signin", () => {
  it("T1: apiGet answered 401 signed_out calls assign('/signin') once and never settles", async () => {
    const api = await load(() => signedOut());
    const s = watch(api.apiGet("/api/patients"));
    await sleep(100);
    expect(fetchMock.mock.calls, "fetch calls").toEqual([["/api/patients", { cache: "no-store" }]]);
    expect(win.location.assign, `window.location.assign calls (the apiGet call is ${describeSettled(s)})`).toHaveBeenCalledTimes(1);
    expect(win.location.assign).toHaveBeenCalledWith("/signin");
    expect({ resolved: s.resolved, rejected: s.rejected }, `the apiGet call 100 ms later: ${describeSettled(s)}`).toEqual({
      resolved: false,
      rejected: false,
    });
  });

  it("T2: apiSend POST and PATCH answered signed_out: one fetch with the init unchanged, one assign, never settles", async () => {
    for (const method of ["POST", "PATCH"] as const) {
      const api = await load(() => signedOut());
      const body = { name: "مريض اختبار", age: 41 };
      const url = method === "POST" ? "/api/patients" : "/api/patients/p1";
      const s = watch(api.apiSend(url, method, body));
      await sleep(100);
      expect(fetchMock.mock.calls, `${method}: fetch calls`).toEqual([
        [url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }],
      ]);
      expect(
        win.location.assign,
        `${method}: window.location.assign calls (the apiSend call is ${describeSettled(s)})`,
      ).toHaveBeenCalledTimes(1);
      expect(win.location.assign).toHaveBeenCalledWith("/signin");
      expect({ resolved: s.resolved, rejected: s.rejected }, `${method}: the apiSend call 100 ms later: ${describeSettled(s)}`).toEqual({
        resolved: false,
        rejected: false,
      });
      vi.unstubAllGlobals();
    }
  });

  it("T3: five concurrent signed_out calls make exactly one assign, and none of them settles", async () => {
    const api = await load(() => signedOut());
    const calls = [1, 2, 3, 4, 5].map((n) => watch(api.apiGet(`/api/patients?n=${n}`)));
    await sleep(100);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(
      win.location.assign,
      `window.location.assign calls (the calls are ${calls.map(describeSettled).join(", ")})`,
    ).toHaveBeenCalledTimes(1);
    expect(win.location.assign).toHaveBeenCalledWith("/signin");
    expect(
      calls.map((s) => ({ resolved: s.resolved, rejected: s.rejected })),
      `the five calls 100 ms later: ${calls.map(describeSettled).join(", ")}`,
    ).toEqual(calls.map(() => ({ resolved: false, rejected: false })));
  });

  it("T4 (negative): 401 invalid_code from /api/auth/code/check rejects with ApiError and doesn't redirect", async () => {
    const api = await load(() => json(401, { error: "invalid_code" }));
    const e = await rejectionOf(api.apiSend("/api/auth/code/check", "POST", { identifier: "x@example.com", code: "00000000" }));
    expect(e).toBeInstanceOf(api.ApiError);
    expect(e).toMatchObject({ status: 401, code: "invalid_code" });
    await sleep(20);
    expect(win.location.assign).not.toHaveBeenCalled();
  });

  it("T5 (negative): 403, 404, 409 and 500 reject with their codes and don't redirect", async () => {
    const cases: { status: number; body: unknown; code: string }[] = [
      { status: 403, body: { error: "forbidden" }, code: "forbidden" },
      { status: 404, body: { error: "not_found" }, code: "not_found" },
      { status: 409, body: { error: "consent_required" }, code: "consent_required" },
      { status: 500, body: {}, code: "http_500" },
    ];
    for (const c of cases) {
      const api = await load(() => json(c.status, c.body));
      const viaGet = await rejectionOf(api.apiGet("/api/patients"));
      expect(viaGet, `apiGet, ${c.status}`).toBeInstanceOf(api.ApiError);
      expect(viaGet, `apiGet, ${c.status}`).toMatchObject({ status: c.status, code: c.code });
      const viaSend = await rejectionOf(api.apiSend("/api/patients", "POST", { name: "x" }));
      expect(viaSend, `apiSend, ${c.status}`).toBeInstanceOf(api.ApiError);
      expect(viaSend, `apiSend, ${c.status}`).toMatchObject({ status: c.status, code: c.code });
      await sleep(20);
      expect(win.location.assign, `assign after ${c.status}`).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it("T6 (negative): a non-JSON 401, 401 {} and 401 other reject with ApiError and don't redirect", async () => {
    const cases: { make: () => Response; label: string; code: string }[] = [
      {
        make: () => new Response("Unauthorized", { status: 401, headers: { "content-type": "text/html" } }),
        label: "text/html Unauthorized",
        code: "http_401",
      },
      { make: () => json(401, {}), label: "{}", code: "http_401" },
      { make: () => json(401, { error: "other" }), label: '{"error":"other"}', code: "other" },
    ];
    for (const c of cases) {
      const api = await load(() => c.make());
      const e = await rejectionOf(api.apiGet("/api/patients"));
      expect(e, c.label).toBeInstanceOf(api.ApiError);
      expect(e, c.label).toMatchObject({ status: 401, code: c.code });
      await sleep(20);
      expect(win.location.assign, `assign after 401 ${c.label}`).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
  });

  it("T7 (negative): a network error rejects apiGet with that same error and doesn't redirect", async () => {
    const network = new TypeError("fetch failed");
    const api = await load(() => Promise.reject(network));
    const e = await rejectionOf(api.apiGet("/api/patients"));
    expect(e).toBe(network);
    await sleep(20);
    expect(win.location.assign).not.toHaveBeenCalled();
  });

  it("T8: while a hold is active a signed_out answer doesn't redirect; releasing the hold does, once", async () => {
    const api = await load(() => signedOut());
    expect(typeof api.holdSignInRedirect, "lib/api.ts exports holdSignInRedirect").toBe("function");
    expect(typeof api.apiFetch, "lib/api.ts exports apiFetch").toBe("function");
    const release = api.holdSignInRedirect();

    const res = await api.apiFetch("/api/recordings/rec1");
    expect(res.status).toBe(401);
    expect(await res.json(), "the body is still readable").toEqual({ error: "signed_out" });

    const e = await rejectionOf(api.apiGet("/api/recordings/rec1"));
    expect(e).toBeInstanceOf(api.ApiError);
    expect(e).toMatchObject({ status: 401, code: "signed_out" });

    await sleep(20);
    expect(win.location.assign, "assign while held").not.toHaveBeenCalled();
    release();
    expect(win.location.assign, "assign after release").toHaveBeenCalledTimes(1);
    expect(win.location.assign).toHaveBeenCalledWith("/signin");
  });

  it("T9: the hold's bookkeeping: a success clears pending, and a release frees only its own hold, once", async () => {
    // (a) hold, signed_out, then a 200, then release: no redirect.
    {
      const api = await load(() => signedOut());
      expect(typeof api.holdSignInRedirect, "lib/api.ts exports holdSignInRedirect").toBe("function");
      const release = api.holdSignInRedirect();
      await rejectionOf(api.apiGet("/api/recordings/rec1"));
      answer = () => json(200, { ok: true });
      expect(await api.apiGet("/api/recordings/rec1")).toEqual({ ok: true });
      release();
      await sleep(20);
      expect(win.location.assign, "(a) assign after signed_out, 200, release").not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    }
    // (b) two holds, signed_out, the first release twice: no redirect; the second: one.
    {
      const api = await load(() => signedOut());
      const first = api.holdSignInRedirect();
      const second = api.holdSignInRedirect();
      await rejectionOf(api.apiGet("/api/recordings/rec1"));
      first();
      first();
      await sleep(20);
      expect(win.location.assign, "(b) assign after the first release, called twice").not.toHaveBeenCalled();
      second();
      expect(win.location.assign, "(b) assign after the second release").toHaveBeenCalledTimes(1);
      expect(win.location.assign).toHaveBeenCalledWith("/signin");
    }
  });

  it("T10: isSignedOut is true only for 401 signed_out, and never consumes the body", async () => {
    const api = await load(() => signedOut());
    expect(typeof api.isSignedOut, "lib/api.ts exports isSignedOut").toBe("function");
    const cases: { res: Response; label: string; want: boolean; json?: unknown; text?: string }[] = [
      { res: json(401, { error: "signed_out" }), label: "401 signed_out", want: true, json: { error: "signed_out" } },
      { res: json(401, { error: "invalid_code" }), label: "401 invalid_code", want: false, json: { error: "invalid_code" } },
      {
        res: new Response("Unauthorized", { status: 401, headers: { "content-type": "text/html" } }),
        label: "401 text/html",
        want: false,
        text: "Unauthorized",
      },
      { res: json(403, { error: "signed_out" }), label: "403 signed_out", want: false, json: { error: "signed_out" } },
      { res: json(200, { error: "signed_out" }), label: "200", want: false, json: { error: "signed_out" } },
    ];
    for (const c of cases) {
      expect(await api.isSignedOut(c.res), c.label).toBe(c.want);
      if (c.text !== undefined) expect(await c.res.text(), `${c.label}: body afterwards`).toBe(c.text);
      else expect(await c.res.json(), `${c.label}: body afterwards`).toEqual(c.json);
    }
  });

  it("T11: the 401 is handled in one place: signed_out only in lib/api.ts, and no raw fetch( outside it but the two named ones", () => {
    const sources = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) out.push(...sources(rel));
        else if (entry.isFile() && /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) out.push(rel);
      }
      return out;
    };
    const files = [...sources("app"), ...sources("components"), ...sources("lib")]
      .filter((f) => !f.startsWith("app/api/") && !f.startsWith("lib/server/"))
      .sort();
    expect(files.length, "source files read").toBeGreaterThan(20);
    expect(files, "lib/api.ts is scanned").toContain("lib/api.ts");
    const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");

    // (a) The literal signed_out appears in no client file but lib/api.ts.
    const namingSignedOut = files.filter((f) => f !== "lib/api.ts" && read(f).includes("signed_out"));
    expect(namingSignedOut, "client files other than lib/api.ts that name signed_out").toEqual([]);

    // (b) Raw fetch( calls: only lib/api.ts, the handout log and the pagehide flush.
    const FETCH = /(?<![A-Za-z0-9_$])fetch\(/g;
    const hits: Record<string, number> = {};
    for (const f of files) {
      if (f === "lib/api.ts") continue;
      const n = (read(f).match(FETCH) ?? []).length;
      if (n > 0) hits[f] = n;
    }
    expect(hits, "raw fetch( calls outside lib/api.ts, by file").toEqual({
      "components/patient/PatientHandout.tsx": 1,
      "components/session/SessionWizard.tsx": 1,
    });
    const wizard = read("components/session/SessionWizard.tsx");
    const at = wizard.search(/(?<![A-Za-z0-9_$])fetch\(/);
    const end = wizard.indexOf("});", at);
    expect(end, "the SessionWizard fetch( call ends").toBeGreaterThan(at);
    expect(wizard.slice(at, end), "the SessionWizard fetch( call is the keepalive flush").toContain("keepalive: true");
  });

  it("T25 (bfcache): a pageshow with persisted resets the once-flag; one without doesn't", async () => {
    const api = await load(() => signedOut());
    const registered = win.addEventListener.mock.calls.find((c) => c[0] === "pageshow");
    expect(registered, "lib/api.ts registers a window pageshow listener at import").toBeDefined();
    const onPageShow = registered![1];

    // (1) The first signed_out redirects.
    void api.apiGet("/api/patients").catch(() => {});
    await sleep(100);
    expect(win.location.assign, "(1) after the first signed_out").toHaveBeenCalledTimes(1);

    // (2) A pageshow that isn't a bfcache restore doesn't reset.
    onPageShow({ persisted: false });
    void api.apiGet("/api/patients").catch(() => {});
    await sleep(100);
    expect(win.location.assign, "(2) after pageshow { persisted: false } and another signed_out").toHaveBeenCalledTimes(1);

    // (3) A bfcache restore does.
    onPageShow({ persisted: true });
    void api.apiGet("/api/patients").catch(() => {});
    await sleep(100);
    expect(win.location.assign, "(3) after pageshow { persisted: true } and another signed_out").toHaveBeenCalledTimes(2);
    expect(win.location.assign.mock.calls).toEqual([["/signin"], ["/signin"]]);
  });
});
