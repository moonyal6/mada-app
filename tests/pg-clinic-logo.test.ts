import { createHash, randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ascii, concat, jpeg, padPng, png, type Bytes } from "./logo-images";
import { SERVER_START_MS, createTestDb, makeDataDir, migrate, startServer, type Server, type TestDb } from "./pg/harness.mjs";

// T5–T15 of #268 (Clinic logo in settings), the API and the database, written
// before the implementation, in a separate session, from the approved spec
// (v2). PR 268-0 ships them with no app code and no migration, so every one is
// red on main by design, until 268a merges. Neither /api/clinic/logo,
// 0035_clinic_logo.sql, its two tables nor clinic_logo_set exists there: the
// fixture's SQL fails 42P01, and the catalog test finds nothing.
//
// The tests import no app code: everything goes through HTTP or SQL. One
// database and one `next start` serve the whole file. The fixture: c1 (seeded,
// comped) with the owner own1, the therapist th1 and the deactivated owner
// own1x; c2 with the owner own2. Each test sets the state it needs.
//
// "Admin" is the harness's admin URL, a superuser. "As mada_app" is `db.url`.

type Row = Record<string, unknown>;

const CREATED_AT = "2026-12-01T09:00:00.000Z";
const TIMEOUT = 120_000;
const CAP = 1_048_576;
const CSP = "sandbox; default-src 'none'";

// The spec's REFUSED (lib/readOnly.ts), byte for byte.
const REFUSED = "لا يمكن تنفيذ هذا الإجراء لأن العيادة في وضع القراءة فقط.";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

let db: TestDb;
let server: Server;
let dataDir: string;
const cookies: Record<string, string> = {};

/* ─── SQL ──────────────────────────────────────────────────────────────── */

type PgErr = { code?: string; message: string };

/** The SQLSTATE a statement fails with, or its rows when it succeeds. */
async function outcome(run: () => Promise<Row[]>): Promise<{ code: string | undefined } | { rows: Row[] }> {
  try {
    return { rows: await run() };
  } catch (e) {
    return { code: (e as PgErr).code };
  }
}

/** One statement as mada_app in its own transaction, in `clinic`'s context (none when null). */
async function asApp(clinic: string | null, sql: string, params?: unknown[]): Promise<Row[]> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  try {
    await client.query("BEGIN");
    if (clinic !== null) await client.query(`SELECT set_config('app.clinic_id', $1, true)`, [clinic]);
    const { rows } = await client.query(sql, params);
    await client.query("COMMIT");
    return rows as Row[];
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** The founder's hand edit of a clinic's status, as admin, when it differs. */
async function flip(clinicId: string, status: string): Promise<void> {
  const client = new pg.Client({ connectionString: db.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('mada.subscription_cause', 'founder', true)`);
    await client.query(`UPDATE subscriptions SET status = $1, reason = 'اختبار' WHERE clinic_id = $2 AND status <> $1`, [status, clinicId]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

/** As admin: the clinic's stored logo, or none when `image` is null. */
async function setLogo(clinicId: string, image: Bytes | null, type = "image/png"): Promise<void> {
  if (image === null) {
    await db.query(`DELETE FROM clinic_logos WHERE clinic_id = $1`, [clinicId]);
    return;
  }
  await db.query(
    `INSERT INTO clinic_logos(clinic_id, content_type, image) VALUES ($1, $2, $3)
     ON CONFLICT (clinic_id) DO UPDATE SET content_type = EXCLUDED.content_type, image = EXCLUDED.image`,
    [clinicId, type, Buffer.from(image)],
  );
}

/** The rows of a table as text, sorted. */
const texts = async (table: "clinic_logos" | "clinic_logo_events", where = "true") =>
  (await db.query(`SELECT t::text AS r FROM ${table} t WHERE ${where} ORDER BY 1`)).map((r) => r.r as string);

/** Every row a save may touch. */
const snapshot = async () => ({
  clinic_logos: await texts("clinic_logos"),
  clinic_logo_events: await texts("clinic_logo_events"),
});

/** A clinic's stored logo, as admin. */
const stored = async (clinicId: string) =>
  (await db.query(`SELECT content_type, encode(image, 'hex') AS image FROM clinic_logos WHERE clinic_id = $1`, [clinicId])).map((r) => ({
    content_type: r.content_type as string,
    image: r.image as string,
  }));

/** A clinic's events after `after`, oldest first. */
const events = (clinicId: string, after = 0) =>
  db.query(
    `SELECT clinic_id, actor_id, old_sha256, new_sha256, at IS NOT NULL AS has_at
     FROM clinic_logo_events WHERE clinic_id = $1 AND id > $2 ORDER BY id`,
    [clinicId, after],
  );

const lastEventId = async () => (await db.query(`SELECT coalesce(max(id), 0)::int AS n FROM clinic_logo_events`))[0].n as number;

/* ─── HTTP ─────────────────────────────────────────────────────────────── */

type Answer = { status: number; bytes: Buffer; json: unknown; headers: Headers };

async function send(
  method: string,
  urlPath: string,
  who: string | null,
  body?: Bytes | ReadableStream<Uint8Array>,
  contentType = "image/png",
): Promise<Answer> {
  const headers: Record<string, string> = {};
  if (who !== null) headers.Cookie = cookies[who];
  if (body !== undefined) headers["content-type"] = contentType;
  const init: RequestInit & { duplex?: "half" } = { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(60_000) };
  if (body instanceof ReadableStream) init.duplex = "half";
  const res = await fetch(server.base + urlPath, init);
  const bytes = Buffer.from(await res.arrayBuffer());
  let json: unknown = undefined;
  if ((res.headers.get("content-type") ?? "").includes("application/json")) json = JSON.parse(bytes.toString("utf8"));
  return { status: res.status, bytes, json, headers: res.headers };
}

const LOGO = "/api/clinic/logo";
const put = (who: string | null, body: Bytes | ReadableStream<Uint8Array>, contentType?: string, query = "") =>
  send("PUT", LOGO + query, who, body, contentType);
const get = (who: string | null, urlPath = LOGO) => send("GET", urlPath, who);
const del = (who: string | null, query = "") => send("DELETE", LOGO + query, who);

/** `bytes` as a body with no Content-Length. */
function chunkedBody(bytes: Bytes): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + 65_536));
      at += 65_536;
    },
  });
}

const noStore = (a: Answer) => (a.headers.get("cache-control") ?? "").includes("no-store");
/** A JSON answer as the assertions compare it. */
const shape = (a: Answer) => ({
  status: a.status,
  body: a.json !== undefined ? a.json : a.bytes.subarray(0, 120).toString("utf8"),
  "no-store": noStore(a),
});
/** An image answer as the assertions compare it; the bytes as hex. */
const image = (a: Answer) => ({ status: a.status, type: a.headers.get("content-type"), image: hex(a.bytes) });
const gives = (bytes: Bytes, type = "image/png") => ({ status: 200, type, image: hex(bytes) });
const saved = (bytes: Bytes) => ({ status: 200, body: { logo: { version: sha(bytes) } }, "no-store": true });
const REMOVED = { status: 200, body: { logo: null }, "no-store": true };
const refusal = (status: number, error: string) => ({ status, body: { error }, "no-store": true });
const READ_ONLY = { status: 403, body: { error: "clinic_read_only", message: REFUSED }, "no-store": true };

/** /settings without React's text-node separators. */
async function settingsPage(who: string): Promise<{ status: number; html: string }> {
  const res = await get(who, "/settings");
  return { status: res.status, html: res.bytes.toString("utf8").replaceAll("<!-- -->", "") };
}

/** Every file and directory under `dir`, sorted. */
const listing = (dir: string) => (readdirSync(dir, { recursive: true }) as string[]).sort();

/* ─── Setup ────────────────────────────────────────────────────────────── */

const ACCOUNTS = [
  { id: "own1", clinic: "c1", role: "owner", phone: "+966500000101", deactivated: false },
  { id: "th1", clinic: "c1", role: "therapist", phone: "+966500000102", deactivated: false },
  { id: "own1x", clinic: "c1", role: "owner", phone: "+966500000103", deactivated: true },
  { id: "own2", clinic: "c2", role: "owner", phone: "+966500000201", deactivated: false },
];

beforeAll(async () => {
  db = await createTestDb();
  dataDir = makeDataDir();
  server = await startServer({
    dataDir,
    env: { DATABASE_URL: db.url, RAILWAY_ENVIRONMENT_NAME: "", SENTRY_DEBUG_ROUTE: "", MADA_CLINIC_ID: undefined },
  });
  await migrate(server.base);
  await db.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ('c2', $1, $2)`, ["عيادة ثانية", CREATED_AT]);
  for (const a of ACCOUNTS) {
    await db.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, NULL, $4)`, [
      a.id,
      `حساب ${a.id}`,
      a.phone,
      CREATED_AT,
    ]);
    await db.query(
      `INSERT INTO memberships(staff_id, clinic_id, role, "createdAt", deactivated_at) VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END)`,
      [a.id, a.clinic, a.role, CREATED_AT, a.deactivated],
    );
    if (a.deactivated) continue;
    const token = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(`mada-session/v1\n${token}`, "utf8").digest("hex");
    await db.query(`SELECT auth_session_create($1, $2)`, [hash, a.id]);
    cookies[a.id] = `mada_session=${token}`;
  }
}, 2 * SERVER_START_MS + 60_000);

afterAll(async () => {
  await server?.stop();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  await db?.drop();
});

/* ─── Tests ────────────────────────────────────────────────────────────── */

describe("#268 the clinic logo, API and database (268-0)", () => {
  it(
    "T5: the owner uploads, reads, replaces and removes the logo, with its headers, and /settings follows",
    async () => {
      await flip("c1", "comped");
      await setLogo("c1", null);
      const first = png(40, 20, 5);

      expect(shape(await put("own1", first, "text/html")), "PUT a PNG labelled text/html").toEqual(saved(first));
      const read = await get("own1");
      expect(
        {
          ...image(read),
          nosniff: read.headers.get("x-content-type-options"),
          "no-store": noStore(read),
          csp: read.headers.get("content-security-policy"),
        },
        "GET",
      ).toEqual({ ...gives(first), nosniff: "nosniff", "no-store": true, csp: CSP });
      const page = await settingsPage("own1");
      expect([page.status, page.html.includes(`${LOGO}?v=${sha(first)}`)], "/settings holds the logo's URL").toEqual([200, true]);

      const logoTables = async () => (await snapshot()).clinic_logos.concat((await snapshot()).clinic_logo_events).join("\n");
      expect((await logoTables()).includes(hex(first)), "control: the first bytes are found in the tables").toBe(true);

      const second = jpeg(48, 24, 5);
      expect(shape(await put("own1", second, "image/png")), "PUT a JPEG labelled image/png").toEqual(saved(second));
      expect(image(await get("own1")), "GET after the replacement").toEqual(gives(second, "image/jpeg"));
      expect(await stored("c1"), "one row").toEqual([{ content_type: "image/jpeg", image: hex(second) }]);
      expect((await logoTables()).includes(hex(first)), "the old bytes are in neither logo table").toBe(false);

      expect(shape(await del("own1")), "DELETE").toEqual(REMOVED);
      expect(await stored("c1"), "no row").toEqual([]);
      expect(shape(await get("own1")), "GET after DELETE").toEqual(refusal(404, "not_found"));
      const after = await settingsPage("own1");
      expect([after.status, after.html.includes(`${LOGO}?v=`)], "no logo URL on /settings").toEqual([200, false]);
      expect(shape(await del("own1")), "DELETE again").toEqual(REMOVED);
    },
    TIMEOUT,
  );

  it(
    "T6: a file over 1 MiB, another format, a cut-off file and a side over 4096 are refused and change nothing; exactly 1 MiB is saved",
    async () => {
      await flip("c1", "comped");
      await setLogo("c1", png(30, 30, 6));
      const before = await snapshot();
      const base = png(20, 20, 61);
      const over = padPng(base, CAP + 1);
      const tooLarge = refusal(413, "image_too_large");
      const invalid = refusal(400, "invalid_image");

      expect({
        "cap + 1, declared": shape(await put("own1", over)),
        "cap + 1, chunked": shape(await put("own1", chunkedBody(over))),
        "11 MB": shape(await put("own1", padPng(base, 11 * 1024 * 1024))),
        SVG: shape(await put("own1", ascii('<svg xmlns="http://www.w3.org/2000/svg"/>'), "image/png")),
        HTML: shape(await put("own1", ascii("<!doctype html><html></html>"), "image/png")),
        GIF: shape(await put("own1", concat(ascii("GIF89a"), [1, 0, 1, 0, 0, 0, 0, 0x3b]), "image/png")),
        "an empty body": shape(await put("own1", new Uint8Array(0))),
        "a cut-off PNG": shape(await put("own1", base.slice(0, base.length - 20))),
        "4097 wide": shape(await put("own1", png(4097, 1))),
      }).toEqual({
        "cap + 1, declared": tooLarge,
        "cap + 1, chunked": tooLarge,
        "11 MB": tooLarge,
        SVG: invalid,
        HTML: invalid,
        GIF: invalid,
        "an empty body": invalid,
        "a cut-off PNG": invalid,
        "4097 wide": refusal(400, "invalid_dimensions"),
      });
      expect(await snapshot(), "rows after every refused PUT").toEqual(before);

      const exact = padPng(base, CAP);
      expect(exact.length, "control: exactly 1 MiB").toBe(CAP);
      expect(shape(await put("own1", exact)), "PUT exactly 1 MiB").toEqual(saved(exact));
    },
    TIMEOUT,
  );

  it(
    "T7: a PUT or DELETE that names another clinic touches only the caller's own logo, and each owner reads only their own",
    async () => {
      await flip("c1", "comped");
      const mine = png(10, 10, 71);
      const theirs = png(12, 12, 72);
      await setLogo("c1", mine);
      await setLogo("c2", theirs);
      const NAME_C2 = "?clinicId=c2&clinic_id=c2";
      const c2Row = () => texts("clinic_logos", "clinic_id = 'c2'");
      const before = await c2Row();
      expect(before, "c2's row").toHaveLength(1);

      const next = png(14, 14, 73);
      expect(shape(await put("own1", next, undefined, NAME_C2)), "own1's PUT naming c2").toEqual(saved(next));
      expect(await c2Row(), "c2's row as text after the PUT").toEqual(before);
      expect({
        own1: image(await get("own1", LOGO + NAME_C2)),
        own2: image(await get("own2", `${LOGO}?clinicId=c1&clinic_id=c1`)),
      }).toEqual({ own1: gives(next), own2: gives(theirs) });

      expect(shape(await del("own1", NAME_C2)), "own1's DELETE naming c2").toEqual(REMOVED);
      expect(await c2Row(), "c2's row as text after the DELETE").toEqual(before);
      expect(shape(await get("own1")), "own1 has no logo").toEqual(refusal(404, "not_found"));
      expect(image(await get("own2")), "while c2's exists").toEqual(gives(theirs));
    },
    TIMEOUT,
  );

  it(
    "T8: as mada_app, clinic_logos gives only the context's clinic and refuses every write, and the events can't be read",
    async () => {
      await setLogo("c1", png(8, 8, 81));
      await setLogo("c2", png(8, 8, 82));
      const SELECT = `SELECT clinic_id FROM clinic_logos ORDER BY clinic_id`;
      const DENIED = { code: "42501" };
      expect({
        "c1 context: SELECT": await asApp("c1", SELECT),
        "no context: SELECT": await asApp(null, SELECT),
        INSERT: await outcome(() =>
          asApp("c1", `INSERT INTO clinic_logos(clinic_id, content_type, image) VALUES ('c1', 'image/png', '\\x01')`),
        ),
        UPDATE: await outcome(() => asApp("c1", `UPDATE clinic_logos SET content_type = 'image/jpeg' WHERE clinic_id = 'c1'`)),
        DELETE: await outcome(() => asApp("c1", `DELETE FROM clinic_logos WHERE clinic_id = 'c1'`)),
        "SELECT clinic_logo_events": await outcome(() => asApp("c1", `SELECT * FROM clinic_logo_events`)),
      }).toEqual({
        "c1 context: SELECT": [{ clinic_id: "c1" }],
        "no context: SELECT": [],
        INSERT: DENIED,
        UPDATE: DENIED,
        DELETE: DENIED,
        "SELECT clinic_logo_events": DENIED,
      });

      // Control, in one admin transaction that is rolled back: with the policy
      // opened, the same read gives c2's row, so the check above can fail.
      const client = new pg.Client({ connectionString: db.ownerUrl });
      await client.connect();
      try {
        await client.query("BEGIN");
        await client.query(`ALTER POLICY clinic_isolation ON clinic_logos USING (true)`);
        await client.query(`SET LOCAL ROLE mada_app`);
        await client.query(`SELECT set_config('app.clinic_id', 'c1', true)`);
        const { rows } = await client.query(SELECT);
        expect(rows, "control: USING (true), mada_app, c1 context").toEqual([{ clinic_id: "c1" }, { clinic_id: "c2" }]);
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        await client.end();
      }
    },
    TIMEOUT,
  );

  it(
    "T9: clinic_logo_set refuses another clinic's context, an actor who isn't an active owner of the clinic and bad arguments, and no row changes",
    async () => {
      await setLogo("c1", png(16, 16, 91));
      const before = await snapshot();
      const NEW = Buffer.from(png(16, 16, 92));
      type Args = [string, string, string | null, Buffer | null];
      const call = (ctx: string | null, args: Args) =>
        outcome(() => asApp(ctx, `SELECT public.clinic_logo_set($1, $2, $3, $4::bytea) AS r`, args));
      const forbidden = { rows: [{ r: "forbidden" }] };
      const seen: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      const run = async (label: string, ctx: string | null, args: Args, expected: unknown) => {
        seen[label] = await call(ctx, args);
        want[label] = expected;
      };

      for (const [kind, type, bytes] of [
        ["save", "image/png", NEW],
        ["removal", null, null],
      ] as const) {
        const as = (clinic: string, actor: string): Args => [clinic, actor, type, bytes];
        await run(`${kind}: c2 context, p_clinic_id c1`, "c2", as("c1", "own1"), { code: "42501" });
        await run(`${kind}: no context`, null, as("c1", "own1"), { code: "42501" });
        for (const actor of ["own2", "th1", "own1x"]) await run(`${kind}: actor ${actor}`, "c1", as("c1", actor), forbidden);
        await run(`${kind}: blank clinic`, "c1", as("   ", "own1"), { code: "22023" });
        await run(`${kind}: blank actor`, "c1", as("c1", "   "), { code: "22023" });
      }
      await run("a type without an image", "c1", ["c1", "own1", "image/png", null], { code: "22023" });
      await run("an image without a type", "c1", ["c1", "own1", null, NEW], { code: "22023" });
      // Bytes that differ from the stored logo, or the answer is `unchanged`.
      await run("image/svg+xml", "c1", ["c1", "own1", "image/svg+xml", NEW], { code: "23514" });
      await run("an empty image", "c1", ["c1", "own1", "image/png", Buffer.alloc(0)], { code: "23514" });
      await run("cap + 1 bytes", "c1", ["c1", "own1", "image/png", Buffer.alloc(CAP + 1, 1)], { code: "23514" });

      expect(seen).toEqual(want);
      expect(await snapshot(), "rows after every refused call").toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "T10: a therapist gets 403 forbidden for every method, also with an invalid or oversized file; signed out gets 401; no row changes",
    async () => {
      await flip("c1", "comped");
      await setLogo("c1", png(18, 18, 101));
      const before = await snapshot();
      const valid = png(18, 18, 102);
      const forbidden = refusal(403, "forbidden");
      const signedOut = refusal(401, "signed_out");
      expect({
        "th1 GET": shape(await get("th1")),
        "th1 PUT, valid": shape(await put("th1", valid)),
        "th1 PUT, invalid": shape(await put("th1", ascii("not an image"))),
        "th1 PUT, oversized": shape(await put("th1", padPng(valid, CAP + 1))),
        "th1 DELETE": shape(await del("th1")),
        "signed out GET": shape(await get(null)),
        "signed out PUT": shape(await put(null, valid)),
        "signed out DELETE": shape(await del(null)),
      }).toEqual({
        "th1 GET": forbidden,
        "th1 PUT, valid": forbidden,
        "th1 PUT, invalid": forbidden,
        "th1 PUT, oversized": forbidden,
        "th1 DELETE": forbidden,
        "signed out GET": signedOut,
        "signed out PUT": signedOut,
        "signed out DELETE": signedOut,
      });
      expect(await snapshot(), "rows after every refused request").toEqual(before);
    },
    TIMEOUT,
  );

  it(
    "T11: while c1 is read_only the owner's PUT and DELETE are refused and GET still works; comped again, DELETE is saved",
    async () => {
      const current = png(22, 22, 111);
      await setLogo("c1", current);
      await flip("c1", "read_only");
      try {
        const before = await snapshot();
        expect({
          "own1 PUT, valid": shape(await put("own1", png(22, 22, 112))),
          "own1 PUT, invalid": shape(await put("own1", ascii("not an image"))),
          "own1 DELETE": shape(await del("own1")),
          "th1 PUT": shape(await put("th1", png(22, 22, 113))),
          "th1 DELETE": shape(await del("th1")),
          "own1 GET": image(await get("own1")),
        }).toEqual({
          "own1 PUT, valid": READ_ONLY,
          "own1 PUT, invalid": READ_ONLY,
          "own1 DELETE": READ_ONLY,
          "th1 PUT": refusal(403, "forbidden"),
          "th1 DELETE": refusal(403, "forbidden"),
          "own1 GET": gives(current),
        });
        expect(await snapshot(), "rows after the refused requests").toEqual(before);
      } finally {
        await flip("c1", "comped");
      }
      expect(shape(await del("own1")), "DELETE once comped again").toEqual(REMOVED);
    },
    TIMEOUT,
  );

  it(
    "T12: each real change adds one event with the actor and the old and new hashes; a repeat changes nothing; the events hold no image",
    async () => {
      await flip("c1", "comped");
      await setLogo("c1", null);
      const a = png(24, 24, 121);
      const b = png(24, 24, 122);
      const event = (old: Bytes | null, now: Bytes | null) => ({
        clinic_id: "c1",
        actor_id: "own1",
        old_sha256: old === null ? null : sha(old),
        new_sha256: now === null ? null : sha(now),
        has_at: true,
      });

      let mark = await lastEventId();
      expect(shape(await put("own1", a)), "the first save").toEqual(saved(a));
      expect(await events("c1", mark), "the first save's event").toEqual([event(null, a)]);

      mark = await lastEventId();
      expect(shape(await put("own1", b)), "the replacement").toEqual(saved(b));
      expect(await events("c1", mark), "the replacement's event").toEqual([event(a, b)]);

      let before = await snapshot();
      expect(shape(await put("own1", b)), "the same file again").toEqual(saved(b));
      expect(await snapshot(), "rows after the same file again").toEqual(before);

      mark = await lastEventId();
      expect(shape(await del("own1")), "the removal").toEqual(REMOVED);
      expect(await events("c1", mark), "the removal's event").toEqual([event(b, null)]);

      before = await snapshot();
      expect(shape(await del("own1")), "the removal again").toEqual(REMOVED);
      expect(await snapshot(), "rows after the removal again").toEqual(before);

      const types = (
        await db.query(
          `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
           WHERE attrelid = 'public.clinic_logo_events'::regclass AND attnum > 0 AND NOT attisdropped`,
        )
      ).map((r) => r.type as string);
      expect(types, "control: the events table's columns").toContain("text");
      expect(types, "no bytea column").not.toContain("bytea");
    },
    TIMEOUT,
  );

  it(
    "T13: a logo adds nothing to MADA_DATA_DIR, survives the directory being emptied and is read from the database",
    async () => {
      await flip("c1", "comped");
      await setLogo("c1", null);
      const first = png(26, 26, 131);
      const files = listing(dataDir);
      expect(shape(await put("own1", first)), "PUT").toEqual(saved(first));
      expect(listing(dataDir), "MADA_DATA_DIR after the PUT").toEqual(files);

      // Only this test's own temporary data directory.
      for (const name of readdirSync(dataDir)) rmSync(path.join(dataDir, name), { recursive: true, force: true });
      expect(listing(dataDir), "control: the directory is empty").toEqual([]);
      expect(image(await get("own1")), "GET with an empty data directory").toEqual(gives(first));

      const second = png(26, 26, 132);
      await db.query(`UPDATE clinic_logos SET image = $1 WHERE clinic_id = 'c1'`, [Buffer.from(second)]);
      expect(image(await get("own1")), "GET after the row's image changed").toEqual(gives(second));
    },
    TIMEOUT,
  );

  it(
    "T14: two uploads that wait on the clinic's row take turns: the second event's old hash is the first's new one, and the stored row is the second's",
    async () => {
      await flip("c1", "comped");
      await setLogo("c1", png(28, 28, 141));
      const mark = await lastEventId();
      const a = png(28, 28, 142);
      const b = png(28, 28, 143);

      const holder = new pg.Client({ connectionString: db.ownerUrl });
      await holder.connect();
      let sent: Promise<PromiseSettledResult<Answer>[]> | undefined;
      let waiting = 0;
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT 1 FROM clinics WHERE id = 'c1' FOR NO KEY UPDATE`);
        sent = Promise.allSettled([put("own1", a), put("own1", b)]);
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          waiting = (
            await db.query(
              `SELECT count(*)::int AS n FROM pg_stat_activity
               WHERE datname = current_database() AND usename = 'mada_app' AND wait_event_type = 'Lock'`,
            )
          )[0].n as number;
          if (waiting === 2) break;
          await sleep(50);
        }
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        await holder.end();
      }
      const answers = (await sent!).map((r) => (r.status === "fulfilled" ? shape(r.value) : String(r.reason)));
      expect({ "uploads waiting on a lock": waiting, answers }).toEqual({ "uploads waiting on a lock": 2, answers: [saved(a), saved(b)] });

      const made = await events("c1", mark);
      expect(made, "one event for each upload").toHaveLength(2);
      const [x, y] = made;
      expect(y.old_sha256, "the second event's old hash is the first's new one").toBe(x.new_sha256);
      expect(
        (await db.query(`SELECT encode(sha256(image), 'hex') AS h FROM clinic_logos WHERE clinic_id = 'c1'`)).map((r) => r.h),
        "the stored row is the second's",
      ).toEqual([y.new_sha256]);
    },
    TIMEOUT,
  );

  it(
    "T15: clinic_logo_set is a volatile definer with a fixed search_path that only mada_app may execute, and its body is qualified and narrow; both tables force RLS with one policy",
    async () => {
      const functions = await db.query(
        `SELECT p.prosecdef, p.provolatile, p.proconfig, p.prosrc,
                ARRAY(SELECT coalesce(r.rolname, 'PUBLIC')::text
                      FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      LEFT JOIN pg_roles r ON r.oid = a.grantee
                      WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
                      ORDER BY 1) AS grantees
         FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'clinic_logo_set'`,
      );
      expect(
        functions.map((f) => ({ definer: f.prosecdef, volatility: f.provolatile, config: f.proconfig, grantees: f.grantees })),
      ).toEqual([{ definer: true, volatility: "v", config: ["search_path=public, pg_temp"], grantees: ["mada_app"] }]);

      const body = functions[0].prosrc as string;
      const tables = (await db.query(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)).map(
        (r) => r.relname as string,
      );
      expect(tables, "control: the tables looked for").toContain("clinics");
      expect({
        "bare table names": tables.filter((t) => new RegExp(`(?<![\\w.])${t}(?!\\w)`, "i").test(body)),
        "a comment": body.includes("--") || body.includes("/*"),
        seat_limit: /seat_limit/i.test(body),
      }).toEqual({ "bare table names": [], "a comment": false, seat_limit: false });

      expect(
        await db.query(
          `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                  (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
           FROM pg_class c
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ('clinic_logos', 'clinic_logo_events')
           ORDER BY 1`,
        ),
      ).toEqual([
        { relname: "clinic_logo_events", relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
        { relname: "clinic_logos", relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
      ]);
    },
    TIMEOUT,
  );
});
