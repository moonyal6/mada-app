// Subscription job (#133): moves each clinic's subscription on when one of its
// dates passes. Run by a Railway cron service, as the database owner role:
//
//   node scripts/subscription-job.mjs
//
// By hand: DATABASE_OWNER_URL=postgres://… node scripts/subscription-job.mjs
//
// The transitions (a row with no period end never moves; read_only never moves):
//   trialing, comped, cancelled   end <= now                  -> read_only
//   active                        end <= now                  -> past_due
//   past_due                      end + 14 x 24 h <= now      -> read_only
//
// Rules this file keeps:
//  - Every end is an instant, and a change is due when end <= now, inclusive.
//    An end that means "last day D" is stored as 00:00 Asia/Riyadh on D+1
//    (founder.mjs --comp-end does it). So a comp whose last day is D flips on
//    the first run at or after 00:00 Riyadh on D+1.
//  - `now` is a parameter and reaches SQL only as a bound value. The CLI
//    passes the process clock and has no flag to change it.
//  - Grace is the past_due status. It ends 14 x 24 hours after the period end,
//    computed with an hours interval, so it does not depend on the session
//    time zone.
//  - A run catches up: conditions compare instants, nothing asks "is today the
//    day". A clinic can take two steps in one run (active -> past_due ->
//    read_only); each step is its own statement in the clinic's one
//    transaction, so each writes its own event, in order.
//  - Only `status` is changed. Plan, seats, override, period and reason stay,
//    so the history row differs from the old one in status only. The
//    subscriptions trigger writes the event (cause scheduled_job, the session
//    role, both rows). The job never writes the history table itself.
//  - One transaction per clinic, on its own connection: BEGIN, set the cause,
//    lock the subscription row FOR NO KEY UPDATE, decide from the locked row,
//    change status, COMMIT. The candidate list is only a hint; READ COMMITTED
//    shows the latest row after a wait, so overlapping runs and a founder
//    change that commits meanwhile never give a second event or a stale flip.
//    Candidates are sorted in JavaScript by code unit, not by collation.
//  - A run always ends: 10 s connect timeout, 10 s lock_timeout, 30 s client
//    side query timeout. A failure inside a clinic's transaction sends no
//    ROLLBACK. The connection is closed with end(), which rolls the open
//    transaction back; a ROLLBACK sent after a query timed out would wait
//    behind that still-active query. A COMMIT that does not answer COMMIT
//    counts as a failure.
//  - Failures are isolated: one clinic's failure is recorded, reported and
//    skipped. Run-level failures (connect, role guard, listing) are reported
//    once and the run rejects.
//  - The role must be a superuser or hold BYPASSRLS; otherwise FORCE row
//    security would list nothing and the run would "succeed" doing nothing.
//    The job needs only SELECT and UPDATE on subscriptions, and INSERT on the
//    history table through the trigger.
//  - Sentry (CLI only) gets the error's message and stack, tagged
//    job=subscription-transitions and, per clinic, clinic_id. No row, no
//    detail, no URL.
//
// For later issues:
//  - #134 stores trial ends as 00:00 Riyadh after the last day.
//  - #139: renewals run in the app through POST /api/payments/renewals; this
//    job's active -> past_due step stays as the fallback.
//  - #139 and #140 keep current_period_end at the renewal date while past_due.
//  - #142 always sets an end on cancelled (a NULL end never moves).
//  - #142's deletion of the saved card is a later hook on the cancelled ->
//    read_only step. This job does not do it.
//
// CLI contract:
//  - Exit 2: DATABASE_OWNER_URL missing, wrong scheme, or unreadable. Nothing
//    was opened. stderr says "subscription-job: DATABASE_OWNER_URL …"; stdout
//    is empty. No fallback to DATABASE_URL; every PG* variable is removed.
//  - Exit 1, run-level failure: stdout empty, one stderr line.
//  - Exit 1 with a result: some clinic failed. stdout is the JSON line, stderr
//    has one line per failed clinic.
//  - Exit 0: no failure. stdout is one JSON line:
//    {"target":{"host","port","database","role"},"now":"<ISO>",
//     "changed":[{"clinicId","from","to"}…],"failed":[{"clinicId","code"}…]}

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import pg from "pg";

export const GRACE_DAYS = 14;

const APPLICATION_NAME = "mada-subscription-job";
const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 30_000;
const SENTRY_FLUSH_MS = 5000;

/**
 * @typedef {{ clinicId: string, from: string, to: string }} Step
 * @typedef {{ clinicId: string, code: string | null }} Failure
 * @typedef {{
 *   target: { host: unknown, port: unknown, database: string, role: string },
 *   now: string,
 *   changed: Step[],
 *   failed: Failure[],
 * }} JobResult
 * @typedef {(error: unknown, context: { clinicId: string | null }) => void | Promise<void>} Report
 */

/**
 * An error's `code` when it looks like one: a SQLSTATE or one of Node's.
 * Never its message.
 * @param {unknown} err
 * @returns {string | null}
 */
function codeOf(err) {
  const code = /** @type {{ code?: unknown } | null | undefined} */ (err)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : null;
}

/** Which run-level step failed, for the CLI's one stderr line. @type {WeakMap<object, "connect" | "role" | "list">} */
const stages = new WeakMap();

/**
 * @param {unknown} err
 * @param {"connect" | "role" | "list"} stage
 */
function mark(err, stage) {
  if (typeof err === "object" && err !== null) stages.set(err, stage);
  return err;
}

/**
 * A client for one connection. The error listener is attached before connect,
 * so an error event on an idle or dying connection can't crash the process.
 * @param {string} connectionString
 * @returns {pg.Client}
 */
function newClient(connectionString) {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    application_name: APPLICATION_NAME,
  });
  client.on("error", () => {});
  return client;
}

/** @param {pg.Client} client */
async function close(client) {
  await client.end().catch(() => {});
}

/**
 * The steps a locked row takes at `now`, from the SQL's own comparisons.
 * @param {string} status
 * @param {boolean | null} ended end <= now (null with no end)
 * @param {boolean | null} graceOver end + grace <= now
 * @returns {string[]} the statuses it moves through, in order
 */
function stepsFor(status, ended, graceOver) {
  if (!ended) return [];
  if (status === "trialing" || status === "comped" || status === "cancelled") return ["read_only"];
  if (status === "active") return graceOver ? ["past_due", "read_only"] : ["past_due"];
  if (status === "past_due") return graceOver ? ["read_only"] : [];
  return [];
}

/**
 * One clinic, one connection, one transaction. Rejects on any failure; the
 * caller closes nothing, this function closes its own connection.
 * @param {string} connectionString
 * @param {string} clinicId
 * @param {Date} now
 * @returns {Promise<Step[]>} the steps, only once they are committed
 */
async function processClinic(connectionString, clinicId, now) {
  const client = newClient(connectionString);
  try {
    try {
      await client.connect();
    } catch (e) {
      throw mark(e, "connect");
    }
    // Set here, not as a startup option: URL query parameters can't override it.
    await client.query("SET lock_timeout = '10s'");
    await client.query("BEGIN");
    await client.query("SELECT set_config('mada.subscription_cause', 'scheduled_job', true)");
    const { rows } = await client.query(
      `SELECT status,
              current_period_end <= $2::timestamptz AS ended,
              current_period_end + make_interval(hours => $3::int) <= $2::timestamptz AS grace_over
         FROM subscriptions WHERE clinic_id = $1 FOR NO KEY UPDATE`,
      [clinicId, now.toISOString(), GRACE_DAYS * 24],
    );
    /** @type {Step[]} */
    const steps = [];
    if (rows[0]) {
      let from = String(rows[0].status);
      for (const to of stepsFor(from, rows[0].ended, rows[0].grace_over)) {
        await client.query("UPDATE subscriptions SET status = $2 WHERE clinic_id = $1", [clinicId, to]);
        steps.push({ clinicId, from, to });
        from = to;
      }
    }
    const done = await client.query("COMMIT");
    // On PG 18 a COMMIT of an aborted transaction answers ROLLBACK.
    if (done.command !== "COMMIT") throw new Error("COMMIT did not commit");
    await close(client);
    return steps;
  } catch (err) {
    // No ROLLBACK: closing the connection rolls the transaction back, and does
    // not wait behind a query that timed out.
    await close(client);
    throw err;
  }
}

/**
 * @param {Report} report
 * @param {unknown} error
 * @param {string | null} clinicId
 */
async function safeReport(report, error, clinicId) {
  try {
    await report(error, { clinicId });
  } catch (e) {
    process.stderr.write(`subscription-job: report failed (${codeOf(e) ?? "no error code"}).\n`);
  }
}

/**
 * Applies every subscription change that has come due at `now`.
 * @param {{ connectionString: string, now: Date, report: Report }} options
 * @returns {Promise<JobResult>}
 */
export async function runSubscriptionJob({ connectionString, now, report }) {
  /** @type {pg.Client | null} */
  let client = null;
  /** @type {{ host: unknown, port: unknown, database: string, role: string }} */
  let target;
  /** @type {string[]} */
  let candidates;
  try {
    try {
      client = newClient(connectionString);
      await client.connect();
    } catch (e) {
      throw mark(e, "connect");
    }
    /** @type {{ rows: { database: string, role: string, bypass: boolean | null }[] }} */
    let who_;
    try {
      await client.query("SET lock_timeout = '10s'");
      who_ = await client.query(
        `SELECT current_database() AS database, current_user AS role,
                (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass`,
      );
    } catch (e) {
      // A failed role query has no line of its own in D12: it reports as a listing failure.
      throw mark(e, "list");
    }
    const who = who_.rows;
    target = { host: client.host, port: client.port, database: who[0].database, role: who[0].role };
    if (!who[0].bypass) {
      throw mark(
        new Error(
          `role ${who[0].role} is neither a superuser nor BYPASSRLS, so row security would hide every subscription`,
        ),
        "role",
      );
    }
    try {
      // Only a pre-filter: each clinic's decision is made from its locked row in processClinic.
      const listed = await client.query(
        `SELECT clinic_id FROM subscriptions
          WHERE (status IN ('trialing','comped','cancelled','active') AND current_period_end <= $1::timestamptz)
             OR (status = 'past_due' AND current_period_end + make_interval(hours => $2::int) <= $1::timestamptz)`,
        [now.toISOString(), GRACE_DAYS * 24],
      );
      candidates = listed.rows.map((r) => String(r.clinic_id));
    } catch (e) {
      throw mark(e, "list");
    }
  } catch (e) {
    await safeReport(report, e, null);
    throw e;
  } finally {
    if (client) await close(client);
  }

  candidates.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  /** @type {Step[]} */
  const changed = [];
  /** @type {Failure[]} */
  const failed = [];
  for (const clinicId of candidates) {
    try {
      changed.push(...(await processClinic(connectionString, clinicId, now)));
    } catch (e) {
      failed.push({ clinicId, code: codeOf(e) });
      await safeReport(report, e, clinicId);
    }
  }
  return { target, now: now.toISOString(), changed, failed };
}

// ---------------------------------------------------------------- CLI

/**
 * Loads and initialises Sentry, only when SENTRY_DSN is set.
 * @returns {typeof import("@sentry/nextjs") | null}
 */
function loadSentry() {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return null;
  try {
    const sentry = createRequire(import.meta.url)("@sentry/nextjs");
    sentry.init({
      dsn,
      release: process.env.RAILWAY_GIT_COMMIT_SHA,
      environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? process.env.NODE_ENV,
      sendDefaultPii: false,
      tracesSampleRate: 0,
      beforeBreadcrumb: () => null,
    });
    return sentry;
  } catch {
    return null;
  }
}

/**
 * Checks DATABASE_OWNER_URL without opening a connection. Every PG* variable
 * is removed first, so an incomplete URL can't be completed into another
 * database.
 * @returns {{ url: string } | { problem: string }}
 */
function ownerUrl() {
  for (const name of Object.keys(process.env)) {
    if (name.toUpperCase().startsWith("PG")) delete process.env[name];
  }
  const url = process.env.DATABASE_OWNER_URL;
  if (!url) return { problem: "DATABASE_OWNER_URL is not set." };
  if (!url.startsWith("postgres://") && !url.startsWith("postgresql://")) {
    return { problem: "DATABASE_OWNER_URL must start with postgres:// or postgresql://. Its value is not shown." };
  }
  try {
    // Constructing reads the URL. The error is not looked at: nothing in it may be printed.
    new pg.Client({ connectionString: url });
  } catch {
    return { problem: "DATABASE_OWNER_URL is not a URL that pg can read. Its value is not shown." };
  }
  return { url };
}

/** @returns {Promise<{ code: number, stderr: string[], stdout: string }>} */
async function runCli() {
  const sentry = loadSentry();
  /** @param {unknown} err @param {string | null} clinicId */
  const capture = (err, clinicId) => {
    if (!sentry) return;
    /** @type {Record<string, string>} */
    const tags = { job: "subscription-transitions" };
    if (clinicId) tags.clinic_id = clinicId;
    // A connect failure's message can carry the host, database or user from
    // DATABASE_OWNER_URL (D11), so only a fixed message is sent for it.
    const sent =
      typeof err === "object" && err !== null && stages.get(err) === "connect"
        ? new Error(`subscription-job: could not connect to the database (${codeOf(err) ?? "no error code"})`)
        : err;
    sentry.captureException(sent, { tags });
  };
  const finish = async (/** @type {number} */ code, /** @type {string[]} */ stderr, /** @type {string} */ stdout) => {
    if (sentry) await Promise.resolve(sentry.flush(SENTRY_FLUSH_MS)).catch(() => {});
    return { code, stderr, stdout };
  };

  const owner = ownerUrl();
  if ("problem" in owner) {
    capture(new Error("subscription-job: DATABASE_OWNER_URL is missing or not usable"), null);
    return finish(2, [`subscription-job: ${owner.problem}`], "");
  }

  /** @type {JobResult} */
  let result;
  try {
    result = await runSubscriptionJob({
      connectionString: owner.url,
      now: new Date(),
      report: (err, { clinicId }) => capture(err, clinicId),
    });
  } catch (e) {
    const stage = typeof e === "object" && e !== null ? stages.get(e) : undefined;
    const line =
      stage === "role"
        ? `subscription-job: ${e instanceof Error ? e.message : "role is neither a superuser nor BYPASSRLS"}.`
        : stage === "list"
          ? `subscription-job: could not list subscriptions (${codeOf(e) ?? "no error code"}).`
          : `subscription-job: could not connect to the database (${codeOf(e) ?? "no error code"}).`;
    return finish(1, [line], "");
  }
  const lines = result.failed.map(
    (f) => `subscription-job: clinic ${f.clinicId} failed (${f.code ?? "no error code"}).`,
  );
  return finish(result.failed.length ? 1 : 0, lines, `${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, stderr, stdout } = await runCli();
  for (const line of stderr) process.stderr.write(`${line}\n`);
  // Forced exit from the last write's callback: never wait for the event loop
  // to empty (a Sentry request or a socket may still be open).
  process.stdout.write(stdout, () => process.exit(code));
}
