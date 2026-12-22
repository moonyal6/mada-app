// Founder command (#44): creates a clinic with its owner account, gives an
// existing clinic (such as c1) an owner, changes an existing clinic's
// subscription by hand (#130: seats, comped with or without an end, a price
// override per seat, each with a reason), or creates a plan version or
// retires one (#128). It is the only way to create a clinic for now: there is
// no self-signup, and the only way to enter a plan's price. A person runs it
// with the database owner's login; the app role can't write these tables.
//
//   node scripts/founder.mjs --clinic-name <name> --owner-name <name> [--phone <phone>] [--email <email>]
//   node scripts/founder.mjs --clinic-id <id>     --owner-name <name> [--phone <phone>] [--email <email>]
//   node scripts/founder.mjs --clinic-id <id> --reason <text> --by <name> [--seats <n>] [--comped [--comp-end <YYYY-MM-DD>]] [--price-override-halalas <n|none>]
//   node scripts/founder.mjs --plan-code <individual|clinic|enterprise> --name-ar <name> --name-en <name> --price-halalas <n> --min-seats <n> --max-seats <n> --report-allowance <n|unlimited> --features <list|none> --public <yes|no>
//   node scripts/founder.mjs --retire-plan <code> --plan-version <n>
//   node scripts/founder.mjs --issue-enterprise-invoice --clinic-id <id> --seats <n> --price-per-seat-halalas <n> --by <name>
//   node scripts/founder.mjs --record-bank-transfer --clinic-id <id> --invoice <n> --amount-halalas <n> --received-on <YYYY-MM-DD> --bank-reference <text> --by <name>
//
// The connection is the DATABASE_OWNER_URL variable of the process
// environment and nothing else. No env file is loaded, there is no fallback
// to DATABASE_URL, and the PG* variables (PGHOST, PGUSER, …) are removed from
// this process before pg can read them. The README ("Creating a clinic and
// its owner") shows how to set it for one command without exporting it.
//
// Exit 0: committed. stdout is one line of JSON; stderr has the target line
//         (and, in the plan-version mode, the price in SAR before it; in the
//         subscription mode, a numeric price override in SAR before it; in the
//         two bank-transfer modes, the price per seat or the amount in SAR
//         before it). The two bank-transfer modes print one JSON line too.
// Exit 1: the database could not be reached, refused, or failed. The last
//         stderr line says why and ends "Nothing was written." The exception
//         is a failed COMMIT: then the outcome is not known, and it says so.
// Exit 2: invalid arguments, or a DATABASE_OWNER_URL that can't be used. No
//         connection was opened.
//
// Rules that hold in every line below:
//  - Every value, typed or generated, reaches the database as a bound
//    parameter ($1, $2, …). No SQL text is ever built from a value.
//  - DATABASE_OWNER_URL is never parsed here. `new URL()` on a malformed
//    value throws an error that carries the whole value, password included.
//    pg parses it, and its parser redacts that.
//  - Until the connection is open, nothing taken from DATABASE_OWNER_URL is
//    printed: not the value, not a host or a database read from it, not a
//    caught error and not its message. After a mistyped URL any of those can
//    hold a piece of the password. Only an error's `code` is printed, with
//    wording written here.
//  - No message repeats an argument, apart from the clinic id that wasn't
//    found, the plan code and version that weren't found, the plan code in
//    the tier and dashboard messages, the invoice number (digits only) in the
//    bank-transfer messages, and the SAR line, which repeats the price, the
//    code, the amount and, in the issue mode, the seats count by design so
//    the person sees what they typed in SAR before anything is written. That
//    is why the argument parser's own messages aren't printed.
//  - The command creates no table, runs no migration, grants nothing and
//    sets no clinic context: the owner role is not subject to the policies.
//  - The subscription mode changes one row of subscriptions, in one
//    transaction, and nothing else: never the plan, and no status other than
//    comped. It sets two transaction-local settings through
//    set_config(…, true): mada.subscription_cause = founder (0018 refuses a
//    write without a cause) and mada.seat_limit_by, the stored --by as a
//    bound parameter, which seat_limit_record (0019) reads as the actor of the
//    seat_limit_events row it writes when seats change. Nothing here writes
//    the clinic's seat_limit: since 0019 the database moves it with the
//    subscription's seats, and refuses any other writer. It locks the
//    subscription row first (FOR NO KEY UPDATE OF s) and the clinic row
//    follows, the order every subscription writer uses (0019, D6). After the
//    change it reads the limit back: a database that has 0018 but not 0019
//    would commit the new seats without moving the limit, so a mismatch rolls
//    everything back (exit 1).
//  - A comp end is the last comped day, inclusive, in Asia/Riyadh: stored as
//    the start of the next day there, computed in SQL from the bound date, and
//    refused when that instant has passed.
//  - The plan-version mode creates the next version of a plan code and
//    retires the code's active version in the same transaction. It takes a
//    SHARE ROW EXCLUSIVE lock on the plans table first, so two runs at once
//    take turns and neither loses to the one-active-version index. Its price
//    is a string of ASCII digits in halalas (1 SAR = 100) from the argument to
//    the bound parameter: never a number, never a float, never in SQL text.
//  - The retire mode sets one version's active flag to false and nothing
//    else. A version already retired exits 0 and is not written.
//  - The two bank-transfer modes call bank_invoice_issue / bank_transfer_record
//    (0031) in one transaction and write nothing else. Every option is
//    required, given once, and no other option is allowed. The function's
//    answer is turned into one refusal line, or into the success JSON built
//    from rows read back in the same transaction. If COMMIT throws, the outcome
//    is not known and the line says so; if COMMIT resolves as anything but
//    COMMIT (an aborted transaction), nothing was written.

import { randomUUID } from "node:crypto";
import process from "node:process";
import { parseArgs } from "node:util";
import pg from "pg";

const { argv, env, stderr, stdout } = process;

const USAGE = [
  "usage: node scripts/founder.mjs --clinic-name <name> --owner-name <name> [--phone <phone>] [--email <email>]",
  "       node scripts/founder.mjs --clinic-id <id>     --owner-name <name> [--phone <phone>] [--email <email>]",
  "       node scripts/founder.mjs --clinic-id <id> --reason <text> --by <name> [--seats <n>] [--comped [--comp-end <YYYY-MM-DD>]] [--price-override-halalas <n|none>]",
  "       node scripts/founder.mjs --plan-code <individual|clinic|enterprise> --name-ar <name> --name-en <name> --price-halalas <n> --min-seats <n> --max-seats <n> --report-allowance <n|unlimited> --features <list|none> --public <yes|no>",
  "       node scripts/founder.mjs --retire-plan <code> --plan-version <n>",
  "       node scripts/founder.mjs --issue-enterprise-invoice --clinic-id <id> --seats <n> --price-per-seat-halalas <n> --by <name>",
  "       node scripts/founder.mjs --record-bank-transfer --clinic-id <id> --invoice <n> --amount-halalas <n> --received-on <YYYY-MM-DD> --bank-reference <text> --by <name>",
  "       Each option once, and at least one of --phone and --email. The subscription form needs at least one of --seats, --comped and --price-override-halalas. The bank-transfer modes take every option, once.",
].join("\n");

/** `multiple`, so an option given twice is seen and refused, instead of the last one winning. */
const OPTIONS = /** @type {const} */ ({
  "clinic-name": { type: "string", multiple: true },
  "clinic-id": { type: "string", multiple: true },
  "owner-name": { type: "string", multiple: true },
  phone: { type: "string", multiple: true },
  email: { type: "string", multiple: true },
  "seat-limit": { type: "string", multiple: true },
  by: { type: "string", multiple: true },
  reason: { type: "string", multiple: true },
  seats: { type: "string", multiple: true },
  comped: { type: "boolean", multiple: true },
  "comp-end": { type: "string", multiple: true },
  "price-override-halalas": { type: "string", multiple: true },
  "plan-code": { type: "string", multiple: true },
  "name-ar": { type: "string", multiple: true },
  "name-en": { type: "string", multiple: true },
  "price-halalas": { type: "string", multiple: true },
  "min-seats": { type: "string", multiple: true },
  "max-seats": { type: "string", multiple: true },
  "report-allowance": { type: "string", multiple: true },
  features: { type: "string", multiple: true },
  public: { type: "string", multiple: true },
  "retire-plan": { type: "string", multiple: true },
  "plan-version": { type: "string", multiple: true },
  "issue-enterprise-invoice": { type: "boolean", multiple: true },
  "record-bank-transfer": { type: "boolean", multiple: true },
  "price-per-seat-halalas": { type: "string", multiple: true },
  invoice: { type: "string", multiple: true },
  "amount-halalas": { type: "string", multiple: true },
  "received-on": { type: "string", multiple: true },
  "bank-reference": { type: "string", multiple: true },
});

/** E.164, exactly as typed: no trimming, no digit conversion, no country-code guessing. */
const PHONE = /^\+[1-9][0-9]{7,14}$/;
/**
 * Plain ASCII, checked before lower-casing: U+212A (Kelvin sign) lower-cases
 * to "k". No `i` flag for the same reason.
 */
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const EMAIL_MAX = 254;
const CONTROL = /\p{Cc}/u;
/** Invisible format characters, removed from a name (#71). Global: `replace` only, never `.test()`. */
const FORMAT = /\p{Cf}/gu;

/** The only role this command writes. */
const ROLE = "owner";

const TARGET = "founder: target: ";
const NOTHING = "Nothing was written.";

/**
 * What to write, validated. Exactly one of `clinicName` and `clinicId` is set.
 * @typedef {{
 *   clinicName: string | null,
 *   clinicId: string | null,
 *   ownerName: string,
 *   phone: string | null,
 *   email: string | null,
 * }} Input
 */

/**
 * What to issue in the issue mode, validated. Numbers stay digit strings.
 * @typedef {{ clinicId: string, seats: string, price: string, by: string }} IssueInput
 */

/**
 * What to record in the record mode, validated. Numbers stay digit strings;
 * `reference` and `by` are the cleaned values.
 * @typedef {{
 *   clinicId: string,
 *   invoice: string,
 *   amount: string,
 *   receivedOn: string,
 *   reference: string,
 *   by: string,
 * }} RecordInput
 */

/**
 * What a committed bank-transfer run wrote: the success JSON.
 * @typedef {Record<string, unknown>} BankWritten
 */

/**
 * What a committed run wrote: the success JSON.
 * @typedef {{
 *   clinic: { id: string, name: string, created: boolean },
 *   owner: { id: string, name: string, phone: string | null, email: string | null },
 *   role: string,
 * }} Written
 */

/**
 * What to change in the subscription mode, validated. `seats` is null when not
 * given. `compEnd` is the typed date, null for none. `override` is null when
 * the option wasn't given; its `halalas` is the digits as typed, or null for
 * `none`.
 * @typedef {{
 *   clinicId: string,
 *   reason: string,
 *   by: string,
 *   seats: number | null,
 *   comped: boolean,
 *   compEnd: string | null,
 *   override: { halalas: string | null } | null,
 * }} SubscriptionInput
 */

/**
 * A subscription as the success JSON prints it. Times are ISO strings.
 * @typedef {{
 *   status: string,
 *   planCode: string | null,
 *   planVersion: number | null,
 *   seats: number,
 *   pricePerSeatOverrideHalalas: number | null,
 *   pricePerSeatOverrideSar: string | null,
 *   currentPeriodStart: string,
 *   currentPeriodEnd: string | null,
 *   reason: string | null,
 * }} SubscriptionJson
 */

/**
 * What a committed subscription run changed: the success JSON. `old` is the
 * row read under the lock, before the change.
 * @typedef {{
 *   clinic: { id: string, name: string, created: false },
 *   subscription: { old: SubscriptionJson, new: SubscriptionJson },
 *   seatLimit: { old: number, new: number },
 * }} SubscriptionWritten
 */

/**
 * What to create in the plan-version mode, validated. `price` is the digit
 * string as typed, never a number. `allowance` is null for unlimited.
 * @typedef {{
 *   code: string,
 *   nameAr: string,
 *   nameEn: string,
 *   price: string,
 *   minSeats: string,
 *   maxSeats: string,
 *   allowance: string | null,
 *   features: string[],
 *   isPublic: boolean,
 * }} PlanInput
 */

/**
 * What a committed plan-version run wrote: the success JSON, built from the
 * stored row.
 * @typedef {{
 *   plan: {
 *     code: string, version: number, nameAr: string, nameEn: string,
 *     pricePerSeatHalalas: number, pricePerSeatSar: string, minSeats: number, maxSeats: number,
 *     reportAllowancePerSeat: number | null, features: string[], active: boolean, public: boolean,
 *   },
 *   retiredVersion: number | null,
 * }} PlanWritten
 */

/**
 * What to retire in the retire mode, validated.
 * @typedef {{ code: string, version: string }} RetireInput
 */

/**
 * What a committed retire run did: the success JSON. `old` is the flag read
 * under FOR NO KEY UPDATE, before the change.
 * @typedef {{
 *   plan: { code: string, version: number },
 *   active: { old: boolean, new: false },
 * }} RetireWritten
 */

/**
 * How a run that got past its checks ended. `last` is the last stderr line,
 * without its `founder: ` prefix.
 * @typedef {{ exit: 0, written: Written | SubscriptionWritten | PlanWritten | RetireWritten | BankWritten } | { exit: 1, last: string }} Outcome
 */

/** An id in the shape of `uid()` in lib/server/db.ts: the prefix and 12 hex digits. @param {string} prefix */
const uid = (prefix) => prefix + randomUUID().replaceAll("-", "").slice(0, 12);

/**
 * An error's `code` when it looks like one: a SQLSTATE (23505) or one of
 * Node's (ECONNREFUSED). Never its message.
 * @param {unknown} err
 * @returns {string | null}
 */
function codeOf(err) {
  const code = /** @type {{ code?: unknown } | null | undefined} */ (err)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : null;
}

/** Exit 2: the reason, then the usage. Nothing was attempted. @param {string} reason */
function refuse(reason) {
  stderr.write(`founder: ${reason}\n${USAGE}\n`);
  return 2;
}

/** What `parseArgs` refused, by its error code. Its message quotes the argument, so it isn't printed. */
const UNREADABLE = {
  ERR_PARSE_ARGS_UNKNOWN_OPTION: "unknown option. The options are listed below.",
  ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL: "unexpected argument. Every value belongs to one of the options below.",
  ERR_PARSE_ARGS_INVALID_OPTION_VALUE:
    "an option has no value. A value that starts with a dash is written --option=value.",
};

/** No positional arguments and no other options: `parseArgs` throws on either. @param {string[]} args */
const parse = (args) => parseArgs({ args, options: OPTIONS, strict: true, allowPositionals: false }).values;

/**
 * A name as it is stored (#71): every format character (\p{Cf}, such as
 * U+200F or U+202E) removed first, then trimmed. Null when that leaves
 * nothing, or when it holds a control character. The same rule as
 * `normalizeStaffName` in lib/staffInput.ts, copied rather than imported
 * because this script imports only node: modules and pg;
 * tests/staff-name-cases.ts runs the same cases through both.
 * @param {string} typed
 */
function storedName(typed) {
  const name = typed.replace(FORMAT, "").trim();
  return name === "" || CONTROL.test(name) ? null : name;
}

const NAME_RULE = "must not be empty, and must not contain a control character such as a line break.";

const CLINIC_ID_EMPTY = "--clinic-id must not be empty.";

/** 0 to 9999 in ASCII digits: no sign, spaces or leading zeros. */
const SEAT_LIMIT = /^(0|[1-9][0-9]{0,3})$/;

/** A comp end: four digits, two, two. A real date from the year 2000 is checked in `compEndOf`. */
const COMP_END = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

/** The options of the other two modes, which the subscription mode refuses. */
const NOT_WITH_SUBSCRIPTION = /** @type {const} */ (["clinic-name", "owner-name", "phone", "email"]);
/** The options that select the subscription mode. */
const SUBSCRIPTION_OPTIONS = /** @type {const} */ ([
  "seats",
  "comped",
  "comp-end",
  "price-override-halalas",
  "reason",
  "by",
]);

/**
 * A comp end as typed when it is a real calendar date of the year 2000 or
 * later (the database casts it with ::date, and 0000-01-01 would pass the
 * date check here and fail that cast), otherwise null.
 * @param {string} typed
 */
function compEndOf(typed) {
  if (!COMP_END.test(typed)) return null;
  const [year, month, day] = typed.split("-").map(Number);
  if (year < 2000) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  const real = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return real ? typed : null;
}

/**
 * The subscription mode's checks, after the given-twice check. Every problem
 * names the option it is about. Nothing here touches the database.
 * @param {ReturnType<typeof parse>} values
 * @returns {{ subscription: SubscriptionInput } | { problem: string }}
 */
function readSubscription(values) {
  for (const name of NOT_WITH_SUBSCRIPTION) {
    if (values[name] !== undefined) {
      return {
        problem:
          `--${name} can't be combined with the subscription options ` +
          "(--seats, --comped, --comp-end, --price-override-halalas, --reason, --by).",
      };
    }
  }
  const clinicId = values["clinic-id"]?.[0];
  const reasonTyped = values.reason?.[0];
  const byTyped = values.by?.[0];
  if (clinicId === undefined) return { problem: "--clinic-id is required to change a subscription." };
  if (reasonTyped === undefined) return { problem: "--reason is required to change a subscription." };
  if (byTyped === undefined) return { problem: "--by is required to change a subscription." };

  const seatsTyped = values.seats?.[0];
  const comped = values.comped !== undefined;
  const compEndTyped = values["comp-end"]?.[0];
  const overrideTyped = values["price-override-halalas"]?.[0];
  if (seatsTyped === undefined && !comped && overrideTyped === undefined) {
    return { problem: "give at least one of --seats, --comped and --price-override-halalas." };
  }
  if (compEndTyped !== undefined && !comped) return { problem: "--comp-end can only be given with --comped." };

  // Used as typed.
  if (clinicId === "") return { problem: CLINIC_ID_EMPTY };
  if (seatsTyped !== undefined && !SEAT_LIMIT.test(seatsTyped)) {
    return {
      problem: "--seats must be a whole number from 0 to 9999, in ASCII digits with no sign, spaces or leading zeros.",
    };
  }
  if (compEndTyped !== undefined && compEndOf(compEndTyped) === null) {
    return { problem: "--comp-end must be a real date written YYYY-MM-DD, from the year 2000 on, in ASCII digits." };
  }
  if (overrideTyped !== undefined && overrideTyped !== "none" && !PLAN_AMOUNT.test(overrideTyped)) {
    return {
      problem:
        "--price-override-halalas must be none, or a whole number of halalas (1 SAR = 100 halalas), " +
        "1 to 9 ASCII digits, with no sign, point, spaces or leading zeros.",
    };
  }
  const reason = storedName(reasonTyped);
  if (reason === null) return { problem: `--reason ${NAME_RULE}` };
  const by = storedName(byTyped);
  if (by === null) return { problem: `--by ${NAME_RULE}` };
  return {
    subscription: {
      clinicId,
      reason,
      by,
      seats: seatsTyped === undefined ? null : Number(seatsTyped),
      comped,
      compEnd: compEndTyped ?? null,
      override: overrideTyped === undefined ? null : { halalas: overrideTyped === "none" ? null : overrideTyped },
    },
  };
}

/** The three tiers: the codes `plans_code_check` (0017) allows. */
const PLAN_CODES = /** @type {const} */ (["individual", "clinic", "enterprise"]);
/** The feature names `plans_features_check` (0017) allows, in the order they are stored. */
const KNOWN_FEATURES = /** @type {const} */ (["impact_dashboard"]);
const DASHBOARD = "impact_dashboard";

/** A whole number of halalas of 1 to 9 ASCII digits: no sign, point, spaces or leading zeros. The same cap as the integer column. */
const PLAN_AMOUNT = /^[1-9][0-9]{0,8}$/;
/** A count of seats: 1 to 9999. */
const PLAN_SEATS = /^[1-9][0-9]{0,3}$/;
/** Reports per seat: 1 to 999999. */
const PLAN_ALLOWANCE = /^[1-9][0-9]{0,5}$/;

/** The options of the plan-version mode. */
const PLAN_CREATE_OPTIONS = /** @type {const} */ ([
  "plan-code",
  "name-ar",
  "name-en",
  "price-halalas",
  "min-seats",
  "max-seats",
  "report-allowance",
  "features",
  "public",
]);
/** The options of the retire mode. */
const PLAN_RETIRE_OPTIONS = /** @type {const} */ (["retire-plan", "plan-version"]);
/** The options of the other modes, which both plan modes refuse. */
const NOT_WITH_PLAN = /** @type {const} */ ([
  "clinic-name",
  "clinic-id",
  "owner-name",
  "phone",
  "email",
  "seat-limit",
  "by",
  ...SUBSCRIPTION_OPTIONS.filter((name) => name !== "by"),
]);

/**
 * An amount in SAR from its digits in halalas: pad to three digits, then put
 * the point before the last two. A string all the way, so no float rounds it.
 * @param {string} digits
 */
function sarOf(digits) {
  const padded = digits.padStart(3, "0");
  return `${padded.slice(0, -2)}.${padded.slice(-2)}`;
}

/**
 * The retire mode's checks, after the given-twice check. Nothing here touches
 * the database.
 * @param {ReturnType<typeof parse>} values
 * @returns {{ retire: RetireInput } | { problem: string }}
 */
function readRetire(values) {
  const foreign = [...NOT_WITH_PLAN, ...PLAN_CREATE_OPTIONS].some((name) => values[name] !== undefined);
  const code = values["retire-plan"]?.[0];
  const version = values["plan-version"]?.[0];
  if (foreign) {
    return {
      problem:
        "--retire-plan retires one version of a plan and can't be combined with any other option than --plan-version.",
    };
  }
  if (code === undefined || version === undefined) return { problem: "--retire-plan needs --plan-version: give both." };
  if (!PLAN_CODES.some((known) => known === code)) {
    return { problem: "--retire-plan must be exactly individual, clinic or enterprise." };
  }
  if (!PLAN_AMOUNT.test(version)) {
    return { problem: "--plan-version must be a whole number of 1 to 9 ASCII digits, with no sign, spaces or leading zeros." };
  }
  return { retire: { code, version } };
}

/**
 * The plan-version mode's checks, after the given-twice check, in the order of
 * the table's columns. Nothing here touches the database.
 * @param {ReturnType<typeof parse>} values
 * @returns {{ plan: PlanInput } | { problem: string }}
 */
function readPlan(values) {
  if (NOT_WITH_PLAN.some((name) => values[name] !== undefined)) {
    return {
      problem:
        "--plan-code creates a plan version and can't be combined with " +
        "--clinic-name, --clinic-id, --owner-name, --phone, --email, --seat-limit, --by or any subscription option " +
        "(--seats, --comped, --comp-end, --price-override-halalas, --reason).",
    };
  }
  const code = values["plan-code"]?.[0];
  const nameArTyped = values["name-ar"]?.[0];
  const nameEnTyped = values["name-en"]?.[0];
  const price = values["price-halalas"]?.[0];
  const minSeats = values["min-seats"]?.[0];
  const maxSeats = values["max-seats"]?.[0];
  const allowanceTyped = values["report-allowance"]?.[0];
  const featuresTyped = values.features?.[0];
  const publicTyped = values.public?.[0];
  if (
    code === undefined ||
    nameArTyped === undefined ||
    nameEnTyped === undefined ||
    price === undefined ||
    minSeats === undefined ||
    maxSeats === undefined ||
    allowanceTyped === undefined ||
    featuresTyped === undefined ||
    publicTyped === undefined
  ) {
    return {
      problem:
        "--plan-code needs --name-ar, --name-en, --price-halalas, --min-seats, --max-seats, " +
        "--report-allowance, --features and --public: give all nine.",
    };
  }
  if (!PLAN_CODES.some((known) => known === code)) {
    return { problem: "--plan-code must be exactly individual, clinic or enterprise." };
  }
  const nameAr = storedName(nameArTyped);
  if (nameAr === null) return { problem: `--name-ar ${NAME_RULE}` };
  const nameEn = storedName(nameEnTyped);
  if (nameEn === null) return { problem: `--name-en ${NAME_RULE}` };
  if (!PLAN_AMOUNT.test(price)) {
    return {
      problem:
        "--price-halalas must be a whole number of halalas (1 SAR = 100 halalas), 1 to 9 ASCII digits, " +
        "with no sign, point, spaces or leading zeros.",
    };
  }
  if (!PLAN_SEATS.test(minSeats)) {
    return { problem: "--min-seats must be a whole number from 1 to 9999, in ASCII digits with no sign, spaces or leading zeros." };
  }
  if (!PLAN_SEATS.test(maxSeats)) {
    return { problem: "--max-seats must be a whole number from 1 to 9999, in ASCII digits with no sign, spaces or leading zeros." };
  }
  if (Number(maxSeats) < Number(minSeats)) return { problem: "--max-seats must not be less than --min-seats." };
  const unlimited = allowanceTyped === "unlimited";
  if (!unlimited && !PLAN_ALLOWANCE.test(allowanceTyped)) {
    return {
      problem:
        "--report-allowance must be unlimited, or a whole number from 1 to 999999 in ASCII digits " +
        "with no sign, spaces or leading zeros.",
    };
  }
  /** @type {string[]} */
  let typedFeatures = [];
  if (featuresTyped !== "none") {
    typedFeatures = featuresTyped.split(",");
    const known = /** @type {readonly string[]} */ (KNOWN_FEATURES);
    if (typedFeatures.some((name) => !known.includes(name)) || new Set(typedFeatures).size !== typedFeatures.length) {
      return {
        problem:
          `--features must be none, or a comma-separated list of: ${KNOWN_FEATURES.join(", ")}. ` +
          "No empty item and no repeated name.",
      };
    }
  }
  if (publicTyped !== "yes" && publicTyped !== "no") return { problem: "--public must be yes or no." };

  // The tier rules, as plans_tier_check has them.
  const tier = (/** @type {string} */ what) => ({ problem: `--plan-code ${code}: ${what}` });
  if (code === "individual" && (minSeats !== "1" || maxSeats !== "1" || unlimited)) {
    return tier("an individual version has 1 seat (--min-seats 1 and --max-seats 1) and a report allowance that is a number.");
  }
  if (code === "clinic" && (Number(minSeats) < 2 || !unlimited)) {
    return tier("a clinic version has at least 2 seats and an unlimited report allowance.");
  }
  if (code === "enterprise" && publicTyped === "yes") return tier("an enterprise version is never public: give --public no.");
  // The dashboard rule, as plans_dashboard_check has it.
  const hasDashboard = typedFeatures.includes(DASHBOARD);
  if (code === "clinic" && !hasDashboard) {
    return { problem: `--features for plan ${code} must include ${DASHBOARD}.` };
  }
  if (code === "individual" && hasDashboard) {
    return { problem: `--features for plan ${code} must not include ${DASHBOARD}.` };
  }
  return {
    plan: {
      code,
      nameAr,
      nameEn,
      price,
      minSeats,
      maxSeats,
      allowance: unlimited ? null : allowanceTyped,
      // Stored in the order of the known list.
      features: KNOWN_FEATURES.filter((name) => typedFeatures.includes(name)),
      isPublic: publicTyped === "yes",
    },
  };
}

const ISSUE_FLAG = "issue-enterprise-invoice";
const RECORD_FLAG = "record-bank-transfer";
/** The options of the issue mode, in the order a missing one is reported. */
const ISSUE_ALLOWED = /** @type {const} */ ([ISSUE_FLAG, "clinic-id", "seats", "price-per-seat-halalas", "by"]);
/** The options of the record mode, in the order a missing one is reported. */
const RECORD_ALLOWED = /** @type {const} */ ([
  RECORD_FLAG,
  "clinic-id",
  "invoice",
  "amount-halalas",
  "received-on",
  "bank-reference",
  "by",
]);
/** The options only the bank-transfer modes have. */
const BANK_ONLY_OPTIONS = /** @type {const} */ ([
  "price-per-seat-halalas",
  "invoice",
  "amount-halalas",
  "received-on",
  "bank-reference",
]);

/**
 * The bank-transfer modes' checks, after the given-twice check. Every option
 * is required and no other is allowed. Every problem starts with the option it
 * is about. Nothing here touches the database.
 * @param {ReturnType<typeof parse>} values
 * @param {"issue" | "record"} mode
 * @returns {{ issue: IssueInput } | { record: RecordInput } | { problem: string }}
 */
function readBank(values, mode) {
  const flag = mode === "issue" ? ISSUE_FLAG : RECORD_FLAG;
  /** @type {readonly string[]} */
  const allowed = mode === "issue" ? ISSUE_ALLOWED : RECORD_ALLOWED;
  for (const name of Object.keys(values)) {
    if (values[/** @type {keyof typeof values} */ (name)] !== undefined && !allowed.includes(name)) {
      return { problem: `--${name} is not an option of --${flag}.` };
    }
  }
  for (const name of allowed) {
    if (values[/** @type {keyof typeof values} */ (name)] === undefined) {
      return { problem: `--${name} is required with --${flag}.` };
    }
  }
  /** @param {string} name */
  const typed = (name) => /** @type {string} */ (values[/** @type {"by"} */ (name)]?.[0]);
  const clinicId = typed("clinic-id");
  if (clinicId === "") return { problem: CLINIC_ID_EMPTY };
  /**
   * @param {string} name
   * @param {RegExp} rule
   * @param {string} what
   */
  const digitsProblem = (name, rule, what) => (rule.test(typed(name)) ? null : { problem: `--${name} ${what}` });
  const ASCII = "in ASCII digits with no sign, point, spaces or leading zeros.";
  if (mode === "issue") {
    const bad =
      digitsProblem("seats", PLAN_SEATS, `must be a whole number from 1 to 9999, ${ASCII}`) ??
      digitsProblem(
        "price-per-seat-halalas",
        PLAN_AMOUNT,
        `must be a whole number of halalas (1 SAR = 100 halalas), 1 to 9 digits, ${ASCII}`,
      );
    if (bad !== null) return bad;
    const by = storedName(typed("by"));
    if (by === null) return { problem: `--by ${NAME_RULE}` };
    return { issue: { clinicId, seats: typed("seats"), price: typed("price-per-seat-halalas"), by } };
  }
  const bad =
    digitsProblem("invoice", PLAN_AMOUNT, `must be an invoice number of 1 to 9 digits, ${ASCII}`) ??
    digitsProblem(
      "amount-halalas",
      PLAN_AMOUNT,
      `must be a whole number of halalas (1 SAR = 100 halalas), 1 to 9 digits, ${ASCII}`,
    );
  if (bad !== null) return bad;
  const receivedOn = compEndOf(typed("received-on"));
  if (receivedOn === null) {
    return { problem: "--received-on must be a real date written YYYY-MM-DD, from the year 2000 on, in ASCII digits." };
  }
  const reference = storedName(typed("bank-reference"));
  if (reference === null) return { problem: `--bank-reference ${NAME_RULE}` };
  const by = storedName(typed("by"));
  if (by === null) return { problem: `--by ${NAME_RULE}` };
  return {
    record: { clinicId, invoice: typed("invoice"), amount: typed("amount-halalas"), receivedOn, reference, by },
  };
}

/**
 * Reads and validates the arguments. Nothing here touches the database.
 * `--issue-enterprise-invoice` or `--record-bank-transfer` selects a
 * bank-transfer mode; `--retire-plan` or `--plan-version` selects the retire mode, then any
 * plan-version option selects that mode; `--seat-limit` is refused with a
 * pointer (#130); any subscription option selects the subscription mode;
 * otherwise the clinic-and-owner checks run.
 * @param {string[]} args
 * @returns {{ input: Input } | { subscription: SubscriptionInput } | { plan: PlanInput } | { retire: RetireInput } | { issue: IssueInput } | { record: RecordInput } | { problem: string }}
 */
function readArguments(args) {
  /** @type {ReturnType<typeof parse>} */
  let values;
  try {
    values = parse(args);
  } catch (e) {
    const code = /** @type {keyof typeof UNREADABLE | null} */ (codeOf(e));
    return { problem: (code && UNREADABLE[code]) || "the arguments could not be read." };
  }
  for (const [name, given] of Object.entries(values)) {
    if (given.length > 1) return { problem: `--${name} was given more than once.` };
  }
  const issuing = values[ISSUE_FLAG] !== undefined;
  const recording = values[RECORD_FLAG] !== undefined;
  if (issuing && recording) {
    return {
      problem: `--${ISSUE_FLAG} and --${RECORD_FLAG} can't be combined: give one.`,
    };
  }
  if (issuing || recording) return readBank(values, issuing ? "issue" : "record");
  // Without a flag these options would be accepted and ignored by the older
  // modes, where they used to be "unknown option".
  for (const name of BANK_ONLY_OPTIONS) {
    if (values[name] !== undefined) {
      return { problem: `--${name} belongs to --${ISSUE_FLAG} or --${RECORD_FLAG}: give one of them.` };
    }
  }
  if (PLAN_RETIRE_OPTIONS.some((name) => values[name] !== undefined)) return readRetire(values);
  if (PLAN_CREATE_OPTIONS.some((name) => values[name] !== undefined)) return readPlan(values);
  if (values["seat-limit"] !== undefined) {
    return {
      problem:
        "--seat-limit is gone: the seat limit follows the subscription's seats. Use --seats with --reason and --by.",
    };
  }
  if (SUBSCRIPTION_OPTIONS.some((name) => values[name] !== undefined)) return readSubscription(values);

  const clinicNameTyped = values["clinic-name"]?.[0];
  const clinicIdTyped = values["clinic-id"]?.[0];
  const ownerNameTyped = values["owner-name"]?.[0];
  const phone = values.phone?.[0] ?? null;
  const emailTyped = values.email?.[0] ?? null;

  if ((clinicNameTyped === undefined) === (clinicIdTyped === undefined)) {
    return { problem: "give exactly one of --clinic-name (create a clinic) and --clinic-id (use an existing one)." };
  }
  if (ownerNameTyped === undefined) return { problem: "--owner-name is required." };
  if (phone === null && emailTyped === null) return { problem: "give --phone, --email or both." };

  const ownerName = storedName(ownerNameTyped);
  if (ownerName === null) return { problem: `--owner-name ${NAME_RULE}` };
  const clinicName = clinicNameTyped === undefined ? null : storedName(clinicNameTyped);
  if (clinicNameTyped !== undefined && clinicName === null) return { problem: `--clinic-name ${NAME_RULE}` };

  // Used as typed.
  if (clinicIdTyped === "") return { problem: CLINIC_ID_EMPTY };

  if (phone !== null && !PHONE.test(phone)) {
    return {
      problem:
        "--phone must be typed in full international form: a plus sign, then the country code and number, " +
        "8 to 15 ASCII digits and nothing else. For example +966501234567.",
    };
  }

  if (emailTyped !== null && (emailTyped.length > EMAIL_MAX || !EMAIL.test(emailTyped))) {
    return {
      problem:
        `--email must be a plain ASCII address such as name@clinic.example, at most ${EMAIL_MAX} characters, ` +
        "with nothing before or after it.",
    };
  }

  return {
    input: {
      clinicName,
      clinicId: clinicIdTyped ?? null,
      ownerName,
      phone,
      // Stored lower-cased: sign-in looks an account up by the stored form.
      email: emailTyped === null ? null : emailTyped.toLowerCase(),
    },
  };
}

/**
 * A client for DATABASE_OWNER_URL, not yet connected, or why the value can't
 * be used. No connection is attempted here. pg parses the value when the
 * client is constructed.
 * @returns {{ client: pg.Client } | { problem: string }}
 */
function ownerClient() {
  const url = env.DATABASE_OWNER_URL;
  if (!url) {
    return { problem: "DATABASE_OWNER_URL is not set. Set it to the database owner's URL, for this command only." };
  }
  // Without this pg takes a value with no scheme, such as a pasted password,
  // for a database name on a host called "base", and looks that host up.
  if (!url.startsWith("postgres://") && !url.startsWith("postgresql://")) {
    return { problem: "DATABASE_OWNER_URL must start with postgres:// or postgresql://. Its value is not shown." };
  }
  // pg fills in whatever the URL leaves out (host, port, user, password,
  // database, TLS mode) from the PG* variables, when the client is
  // constructed and again when it looks for a password. Removed from this
  // process first, so an incomplete URL can't be completed into some other
  // database. What is still left out falls back to pg's built-in defaults
  // (localhost, 5432, the operating-system user); the target line shows it.
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith("PG")) delete env[name];
  }
  try {
    return { client: new pg.Client({ connectionString: url }) };
  } catch {
    // The error is not looked at: there is nothing in it that may be printed.
    return {
      problem:
        "DATABASE_OWNER_URL is not a URL that pg can read. Its value is not shown. " +
        "Check the port, and that reserved characters in the password (such as / @ : ? #) are percent-encoded.",
    };
  }
}

/**
 * The words for an error that happened before COMMIT was sent. Only the
 * error's code and constraint name are read.
 * @param {unknown} err
 */
function explain(err) {
  const code = codeOf(err);
  const constraint = /** @type {{ constraint?: unknown } | null | undefined} */ (err)?.constraint;
  // When both collide Postgres reports the phone.
  if (code === "23505" && constraint === "staff_phone_key") return "that phone is already stored for an account.";
  if (code === "23505" && constraint === "staff_email_key") return "that email is already stored for an account.";
  if (code === "23514" && constraint === "subscriptions_enterprise_price_check") {
    return "an enterprise subscription must keep a price override.";
  }
  if (code === "23514" && constraint === "subscriptions_period_check") {
    return "the comp end must be after the current period's start.";
  }
  if (code === "42P01") {
    return "a table is missing (42P01): this database is not migrated. The server migrates it on its first request.";
  }
  if (code === "42703") {
    return "a column is missing (42703): this database is not migrated. The server migrates it on its first request.";
  }
  if (code === "42501") {
    return "permission denied (42501): DATABASE_OWNER_URL must connect as the role that owns the tables, not as the app role.";
  }
  if (code === "42883") {
    return "a function is missing (42883): this database is not migrated to 0031_bank_transfers.sql. The server migrates it on its first request.";
  }
  if (code === "23505" && constraint === "subscription_invoice_attempts_method_reference_key") {
    return "that bank reference is already recorded on a payment.";
  }
  if (code === "23505" && constraint === "subscription_bank_transfers_invoice_number_key") {
    return "that invoice is already paid.";
  }
  if (code !== null) return `database error ${code}, before COMMIT was sent.`;
  return "the connection was lost, or the run failed, before COMMIT was sent (no error code).";
}

/**
 * Connects and prints the target line. Never throws: null when connected,
 * otherwise the Outcome to end with.
 * @param {pg.Client} client
 * @returns {Promise<Outcome | null>}
 */
async function connect(client) {
  // Open the connection and ask the server where this is. A run that fails
  // here has no target line, and its last line carries only the error's code.
  /** @type {{ database: string, role: string }} */
  let who;
  try {
    await client.connect();
    [who] = (await client.query("SELECT current_database() AS database, current_user AS role")).rows;
  } catch (e) {
    return { exit: 1, last: `could not connect to the database (${codeOf(e) ?? "no error code"}). ${NOTHING}` };
  }
  // Where this run writes, before it writes: host and port as pg parsed and
  // connected to them, database and role as the server reports them.
  stderr.write(`${TARGET}host ${client.host}, port ${client.port}, database ${who.database}, role ${who.role}\n`);
  return null;
}

/** The end of a run whose --clinic-id matched no clinic. @param {string} id @returns {Outcome} */
const noClinic = (id) => ({ exit: 1, last: `no clinic with id ${JSON.stringify(id)}. ${NOTHING}` });

/**
 * Connects, prints the target line, and does the writes in one transaction.
 * Never throws: every way it can end is an Outcome.
 * @param {pg.Client} client
 * @param {Input} input
 * @returns {Promise<Outcome>}
 */
async function write(client, input) {
  const failed = await connect(client);
  if (failed !== null) return failed;

  let commitSent = false;
  try {
    const at = new Date().toISOString();
    await client.query("BEGIN");

    /** @type {Written["clinic"]} */
    let clinic;
    if (input.clinicId === null) {
      clinic = { id: uid("c"), name: /** @type {string} */ (input.clinicName), created: true };
      await client.query(`INSERT INTO clinics(id, name, "createdAt") VALUES ($1, $2, $3)`, [clinic.id, clinic.name, at]);
    } else {
      const found = await client.query("SELECT id, name FROM clinics WHERE id = $1", [input.clinicId]);
      if (found.rows.length === 0) {
        await client.query("ROLLBACK").catch(() => {});
        return noClinic(input.clinicId);
      }
      clinic = { id: found.rows[0].id, name: found.rows[0].name, created: false };
    }

    const owner = { id: uid("u"), name: input.ownerName, phone: input.phone, email: input.email };
    await client.query(`INSERT INTO staff(id, name, phone, email, "createdAt") VALUES ($1, $2, $3, $4, $5)`, [
      owner.id,
      owner.name,
      owner.phone,
      owner.email,
      at,
    ]);
    await client.query(`INSERT INTO memberships(staff_id, clinic_id, role, "createdAt") VALUES ($1, $2, $3, $4)`, [
      owner.id,
      clinic.id,
      ROLE,
      at,
    ]);

    commitSent = true;
    await client.query("COMMIT");
    return { exit: 0, written: { clinic, owner, role: ROLE } };
  } catch (e) {
    if (commitSent) {
      // The server may have committed before the failure reached us, so
      // "Nothing was written." would be a guess.
      return {
        exit: 1,
        last:
          `COMMIT failed (${codeOf(e) ?? "no error code"}). It is not known whether the rows were written. ` +
          "Look for the account before running this again (README, Creating a clinic and its owner).",
      };
    }
    await client.query("ROLLBACK").catch(() => {});
    return { exit: 1, last: `${explain(e)} ${NOTHING}` };
  }
}

/**
 * A subscription row as the JSON prints it.
 * @param {Record<string, any>} row
 * @returns {SubscriptionJson}
 */
function subscriptionJson(row) {
  const override = row.price_per_seat_override_halalas;
  return {
    status: row.status,
    planCode: row.plan_code,
    planVersion: row.plan_version,
    seats: row.seats,
    pricePerSeatOverrideHalalas: override,
    pricePerSeatOverrideSar: override === null ? null : sarOf(String(override)),
    currentPeriodStart: row.current_period_start.toISOString(),
    currentPeriodEnd: row.current_period_end === null ? null : row.current_period_end.toISOString(),
    reason: row.reason,
  };
}

/**
 * The subscription mode: connects, prints the target line, and changes one
 * clinic's subscription in one transaction (steps 1 to 8 of D7 in #130). The
 * only values in the statement text are fixed fragments; every typed value is
 * a bound parameter. Never throws: every way it can end is an Outcome.
 * @param {pg.Client} client
 * @param {SubscriptionInput} input
 * @returns {Promise<Outcome>}
 */
async function writeSubscription(client, input) {
  const failed = await connect(client);
  if (failed !== null) return failed;

  let commitSent = false;
  try {
    await client.query("BEGIN");
    // Transaction-local: they end with this transaction.
    await client.query("SELECT set_config('mada.subscription_cause', 'founder', true)");
    await client.query("SELECT set_config('mada.seat_limit_by', $1, true)", [input.by]);
    // The subscription row first, then the clinic row the sync takes: the
    // lock order of 0019 (D6).
    const found = await client.query(
      "SELECT s.*, c.name, c.seat_limit FROM subscriptions s JOIN clinics c ON c.id = s.clinic_id WHERE s.clinic_id = $1 FOR NO KEY UPDATE OF s",
      [input.clinicId],
    );
    if (found.rows.length === 0) {
      await client.query("ROLLBACK").catch(() => {});
      return noClinic(input.clinicId);
    }
    const [old] = found.rows;

    if (input.compEnd !== null) {
      const check = await client.query(
        "SELECT (($1::date + 1)::timestamp AT TIME ZONE 'Asia/Riyadh') > now() AS upcoming",
        [input.compEnd],
      );
      if (check.rows[0].upcoming !== true) {
        await client.query("ROLLBACK").catch(() => {});
        return { exit: 1, last: `--comp-end is a day that has already passed in Asia/Riyadh. ${NOTHING}` };
      }
    }

    /** @type {unknown[]} */
    const params = [input.clinicId];
    /** @param {unknown} value */
    const bind = (value) => `$${params.push(value)}`;
    /** @type {string[]} */
    const sets = [];
    if (input.seats !== null) sets.push(`seats = ${bind(input.seats)}`);
    if (input.comped) {
      sets.push("status = 'comped'");
      sets.push(
        input.compEnd === null
          ? "current_period_end = NULL"
          : `current_period_end = (${bind(input.compEnd)}::date + 1)::timestamp AT TIME ZONE 'Asia/Riyadh'`,
      );
      // The start says when the comp began: kept when it already was one.
      sets.push("current_period_start = CASE WHEN status = 'comped' THEN current_period_start ELSE now() END");
    }
    if (input.override !== null) sets.push(`price_per_seat_override_halalas = ${bind(input.override.halalas)}`);
    sets.push(`reason = ${bind(input.reason)}`);
    const updated = await client.query(
      `UPDATE subscriptions SET ${sets.join(", ")} WHERE clinic_id = $1 RETURNING *`,
      params,
    );
    const next = updated.rows[0];

    const limit = await client.query("SELECT seat_limit FROM clinics WHERE id = $1", [input.clinicId]);
    const newLimit = limit.rows[0].seat_limit;
    if (input.seats !== null && newLimit !== next.seats) {
      // 0018 without 0019: the seats would commit and the limit would not follow (D12).
      await client.query("ROLLBACK").catch(() => {});
      return {
        exit: 1,
        last:
          "the seat limit did not follow the subscription's seats: this database is not migrated " +
          `to 0019_seat_limit_follows_subscription.sql. The server migrates it on its first request. ${NOTHING}`,
      };
    }

    commitSent = true;
    await client.query("COMMIT");
    return {
      exit: 0,
      written: {
        clinic: { id: old.clinic_id, name: old.name, created: false },
        subscription: { old: subscriptionJson(old), new: subscriptionJson(next) },
        seatLimit: { old: old.seat_limit, new: newLimit },
      },
    };
  } catch (e) {
    if (commitSent) {
      // As in write(): the server may have committed before the failure
      // reached us.
      return {
        exit: 1,
        last:
          `COMMIT failed (${codeOf(e) ?? "no error code"}). It is not known whether the subscription was changed. ` +
          "Look at the clinic's subscription and its last subscription_events row (with --seats, also its seat_limit " +
          "and last seat_limit_events row) before running this again (README, Creating a clinic and its owner).",
      };
    }
    await client.query("ROLLBACK").catch(() => {});
    return { exit: 1, last: `${explain(e)} ${NOTHING}` };
  }
}

/**
 * The plan-version mode: connects, prints the target line, and in one
 * transaction takes the table lock, retires the code's active version (if
 * any) and creates the next one. Every value is a bound parameter; the
 * statement text holds only the database clock. Never throws: every way it
 * can end is an Outcome.
 * @param {pg.Client} client
 * @param {PlanInput} input
 * @returns {Promise<Outcome>}
 */
async function writePlan(client, input) {
  const failed = await connect(client);
  if (failed !== null) return failed;

  let commitSent = false;
  try {
    await client.query("BEGIN");
    // Two runs at once take turns here, so neither meets the index that
    // allows one active version per code. Plain reads and the app role's
    // SELECT don't wait on it.
    await client.query("LOCK TABLE plans IN SHARE ROW EXCLUSIVE MODE");
    const next = await client.query("SELECT coalesce(max(version), 0) + 1 AS v FROM plans WHERE code = $1", [input.code]);
    const retired = await client.query("UPDATE plans SET active = false WHERE code = $1 AND active RETURNING version", [
      input.code,
    ]);
    const made = await client.query(
      "INSERT INTO plans(code, version, name_ar, name_en, price_per_seat_halalas, min_seats, max_seats, report_allowance_per_seat, features, active, public, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, clock_timestamp()) RETURNING *",
      [
        input.code,
        next.rows[0].v,
        input.nameAr,
        input.nameEn,
        input.price,
        input.minSeats,
        input.maxSeats,
        input.allowance,
        input.features,
        true,
        input.isPublic,
      ],
    );
    const row = made.rows[0];

    commitSent = true;
    await client.query("COMMIT");
    return {
      exit: 0,
      written: {
        plan: {
          code: row.code,
          version: row.version,
          nameAr: row.name_ar,
          nameEn: row.name_en,
          pricePerSeatHalalas: row.price_per_seat_halalas,
          pricePerSeatSar: sarOf(String(row.price_per_seat_halalas)),
          minSeats: row.min_seats,
          maxSeats: row.max_seats,
          reportAllowancePerSeat: row.report_allowance_per_seat,
          features: row.features,
          active: row.active,
          public: row.public,
        },
        retiredVersion: retired.rows.length === 0 ? null : retired.rows[0].version,
      },
    };
  } catch (e) {
    if (commitSent) {
      // As in write(): the server may have committed before the failure
      // reached us.
      return {
        exit: 1,
        last:
          `COMMIT failed (${codeOf(e) ?? "no error code"}). It is not known whether the plan version was created. ` +
          "Look at the plans table, as the owner, before running this again (README, Creating a clinic and its owner).",
      };
    }
    await client.query("ROLLBACK").catch(() => {});
    return { exit: 1, last: `${explain(e)} ${NOTHING}` };
  }
}

/**
 * The retire mode: connects, prints the target line, and sets one version's
 * active flag to false in one transaction. A version that is already retired
 * is left alone and is not an error. Never throws: every way it can end is an
 * Outcome.
 * @param {pg.Client} client
 * @param {RetireInput} input
 * @returns {Promise<Outcome>}
 */
async function writeRetire(client, input) {
  const failed = await connect(client);
  if (failed !== null) return failed;

  let commitSent = false;
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT active FROM plans WHERE code = $1 AND version = $2 FOR NO KEY UPDATE", [
      input.code,
      input.version,
    ]);
    if (found.rows.length === 0) {
      await client.query("ROLLBACK").catch(() => {});
      return { exit: 1, last: `no plan ${JSON.stringify(input.code)} version ${input.version}. ${NOTHING}` };
    }
    const was = found.rows[0].active === true;
    if (was) {
      await client.query("UPDATE plans SET active = false WHERE code = $1 AND version = $2", [input.code, input.version]);
    }

    commitSent = true;
    await client.query("COMMIT");
    return {
      exit: 0,
      written: { plan: { code: input.code, version: Number(input.version) }, active: { old: was, new: false } },
    };
  } catch (e) {
    if (commitSent) {
      return {
        exit: 1,
        last:
          `COMMIT failed (${codeOf(e) ?? "no error code"}). It is not known whether the plan version was retired. ` +
          "Look at the plans table, as the owner, before running this again (README, Creating a clinic and its owner).",
      };
    }
    await client.query("ROLLBACK").catch(() => {});
    return { exit: 1, last: `${explain(e)} ${NOTHING}` };
  }
}

/**
 * A number or a status the database answered, for a message: only digits, or
 * lower-case letters and underscores, are ever printed.
 * @param {unknown} value
 * @param {RegExp} shape
 */
const shown = (value, shape) => (shape.test(String(value)) ? String(value) : "unknown");
const DIGITS = /^[0-9]+$/;
const STATUS = /^[a-z_]+$/;

/**
 * The refusal line for a function's answer other than the one that writes.
 * Every line ends with "Nothing was written."
 * @param {Record<string, any>} r the function's jsonb answer
 * @param {string} clinicId
 * @param {string | null} invoice the invoice number, digits, in the record mode
 * @returns {Outcome}
 */
function refusalOf(r, clinicId, invoice) {
  const status = shown(r.status, STATUS);
  /** @param {string} text @returns {Outcome} */
  const say = (text) => ({ exit: 1, last: `${text} ${NOTHING}` });
  switch (r.result) {
    case "unknown_clinic":
      return noClinic(clinicId);
    case "not_allowed":
      return say(
        `a subscription in status ${status} can't be given an enterprise invoice: ` +
          "only a trialing, comped or read-only clinic, or an active or past-due enterprise one.",
      );
    case "no_plan":
      return say("there is no active enterprise plan version: create one first (--plan-code enterprise).");
    case "seats_out_of_range":
      return say(
        `--seats must be from ${shown(r.min, DIGITS)} to ${shown(r.max, DIGITS)} for the active enterprise plan.`,
      );
    case "payment_in_progress":
      return say(
        "a card payment is in progress for this clinic (started within the last 15 minutes): wait for it to finish.",
      );
    case "unknown_invoice":
      return say(`no enterprise invoice ${invoice} for this clinic.`);
    case "already_paid":
      return say(`invoice ${invoice} is already paid.`);
    case "void":
      return say(`invoice ${invoice} is void: issue a new one.`);
    case "amount_mismatch":
      return say(
        `--amount-halalas must equal the invoice total, ${shown(r.total_halalas, DIGITS)} halalas: partial payments are not recorded.`,
      );
    case "reference_used":
      return say("that bank reference is already recorded on a payment.");
    case "received_in_future":
      return say("--received-on is later than today in Asia/Riyadh.");
    case "expired":
      return say("the invoice's period has ended: issue a new invoice.");
    case "not_applicable":
      return say(
        `the subscription (status ${status}) has moved on since the invoice was issued: issue a new invoice.`,
      );
    case "plan_retired":
      return say("the plan version on the invoice is retired: issue a new invoice on the active version.");
    default:
      return say("the database answered an unexpected result. (no change was committed)");
  }
}

/**
 * Sends COMMIT. The caller has set `commitSent` first. A COMMIT on an aborted
 * transaction resolves as ROLLBACK instead of throwing; that is a refusal.
 * @param {pg.Client} client
 * @returns {Promise<Outcome | null>} null when committed
 */
async function commitBank(client) {
  const done = await client.query("COMMIT");
  if (done.command !== "COMMIT") return { exit: 1, last: `the transaction was rolled back. ${NOTHING}` };
  return null;
}

/**
 * The end of a bank-transfer run that threw.
 * @param {pg.Client} client
 * @param {unknown} e
 * @param {boolean} commitSent
 * @param {"invoice" | "transfer"} what
 * @returns {Promise<Outcome>}
 */
async function bankFailure(client, e, commitSent, what) {
  if (commitSent) {
    // As in write(): the server may have committed before the failure reached us.
    const look =
      what === "invoice"
        ? "subscription_invoices and subscription_bank_invoices"
        : "subscription_invoices, subscription_bank_invoices, subscription_invoice_attempts, subscription_bank_transfers " +
          "and the clinic's last subscription_events row";
    return {
      exit: 1,
      last:
        `COMMIT failed (${codeOf(e) ?? "no error code"}). It is not known whether the ${what} was written. ` +
        `Look at ${look}, as the owner, before running this again (README, Creating a clinic and its owner).`,
    };
  }
  await client.query("ROLLBACK").catch(() => {});
  return { exit: 1, last: `${explain(e)} ${NOTHING}` };
}

/**
 * The issue mode: connects, prints the target line, and calls
 * bank_invoice_issue in one transaction. It is the first statement after
 * BEGIN, so the app role is refused there (42501). Never throws: every way it
 * can end is an Outcome.
 * @param {pg.Client} client
 * @param {IssueInput} input
 * @returns {Promise<Outcome>}
 */
async function writeIssue(client, input) {
  const failed = await connect(client);
  if (failed !== null) return failed;

  let commitSent = false;
  try {
    await client.query("BEGIN");
    const called = await client.query("SELECT public.bank_invoice_issue($1, $2, $3, $4) AS r", [
      input.clinicId,
      input.seats,
      input.price,
      input.by,
    ]);
    const r = called.rows[0].r;
    if (r.result !== "issued") {
      await client.query("ROLLBACK").catch(() => {});
      return refusalOf(r, input.clinicId, null);
    }
    const invoice = (
      await client.query(
        "SELECT number, status, period_start, period_end, total_halalas FROM subscription_invoices WHERE number = $1 AND clinic_id = $2",
        [r.invoice_number, input.clinicId],
      )
    ).rows[0];
    const bank = (
      await client.query("SELECT plan_code, plan_version, kind, seats FROM subscription_bank_invoices WHERE invoice_number = $1", [
        r.invoice_number,
      ])
    ).rows[0];
    const clinic = (await client.query("SELECT id, name FROM clinics WHERE id = $1", [input.clinicId])).rows[0];

    commitSent = true;
    const refused = await commitBank(client);
    if (refused !== null) return refused;
    return {
      exit: 0,
      written: {
        clinic: { id: clinic.id, name: clinic.name },
        invoice: {
          number: invoice.number,
          kind: bank.kind,
          status: "open",
          periodStart: invoice.period_start.toISOString(),
          periodEnd: invoice.period_end.toISOString(),
          seats: bank.seats,
          unitPriceHalalas: r.unit_halalas,
          unitPriceSar: sarOf(String(r.unit_halalas)),
          totalHalalas: invoice.total_halalas,
          totalSar: sarOf(String(invoice.total_halalas)),
        },
        plan: { code: bank.plan_code, version: bank.plan_version },
        voided: r.voided,
        issuedBy: input.by,
      },
    };
  } catch (e) {
    return bankFailure(client, e, commitSent, "invoice");
  }
}

/**
 * The record mode: connects, prints the target line, and calls
 * bank_transfer_record in one transaction. The subscription is read first,
 * FOR NO KEY UPDATE (the lock order of the function, and the app role is
 * refused there), but a missing row does not end the run: on a database not
 * migrated to 0031 the call itself must say so. Never throws: every way it can
 * end is an Outcome.
 * @param {pg.Client} client
 * @param {RecordInput} input
 * @returns {Promise<Outcome>}
 */
async function writeRecord(client, input) {
  const failed = await connect(client);
  if (failed !== null) return failed;

  let commitSent = false;
  try {
    await client.query("BEGIN");
    const old = (
      await client.query(
        "SELECT s.*, c.name FROM subscriptions s JOIN clinics c ON c.id = s.clinic_id WHERE s.clinic_id = $1 FOR NO KEY UPDATE OF s",
        [input.clinicId],
      )
    ).rows[0];
    const called = await client.query("SELECT public.bank_transfer_record($1, $2, $3, $4, $5::date, $6) AS r", [
      input.clinicId,
      input.invoice,
      input.amount,
      input.reference,
      input.receivedOn,
      input.by,
    ]);
    const r = called.rows[0].r;
    if (r.result !== "recorded" || old === undefined) {
      await client.query("ROLLBACK").catch(() => {});
      if (r.result === "recorded") {
        return { exit: 1, last: `the database answered an unexpected result. (no change was committed) ${NOTHING}` };
      }
      return refusalOf(r, input.clinicId, input.invoice);
    }
    const paid = (
      await client.query(
        "SELECT a.id, a.reference, a.amount_halalas, t.received_on::text AS received_on, t.recorded_by, i.status, i.paid_at, i.total_halalas " +
          "FROM subscription_invoice_attempts a JOIN subscription_bank_transfers t ON t.attempt_id = a.id " +
          "JOIN subscription_invoices i ON i.number = a.invoice_number WHERE a.id = $1",
        [r.attempt_id],
      )
    ).rows[0];
    const next = (await client.query("SELECT * FROM subscriptions WHERE clinic_id = $1", [input.clinicId])).rows[0];

    commitSent = true;
    const refused = await commitBank(client);
    if (refused !== null) return refused;
    return {
      exit: 0,
      written: {
        clinic: { id: old.clinic_id, name: old.name },
        invoice: {
          number: r.invoice_number,
          status: "paid",
          paidAt: paid.paid_at.toISOString(),
          totalHalalas: paid.total_halalas,
          totalSar: sarOf(String(paid.total_halalas)),
        },
        payment: {
          attemptId: Number(paid.id),
          method: "bank_transfer",
          reference: paid.reference,
          amountHalalas: paid.amount_halalas,
          amountSar: sarOf(String(paid.amount_halalas)),
          receivedOn: paid.received_on,
          recordedBy: paid.recorded_by,
        },
        subscription: { old: subscriptionJson(old), new: subscriptionJson(next) },
      },
    };
  } catch (e) {
    return bankFailure(client, e, commitSent, "transfer");
  }
}

/** @returns {Promise<number>} the exit code */
async function main() {
  // Everything is checked before any connection is opened.
  const read = readArguments(argv.slice(2));
  if ("problem" in read) return refuse(read.problem);
  const owner = ownerClient();
  if ("problem" in owner) return refuse(owner.problem);
  const { client } = owner;

  // The plan-version mode shows its price in SAR before it connects, and only
  // once everything above has passed: a refused run prints no such line.
  if ("plan" in read) {
    stderr.write(
      `founder: price per seat: ${sarOf(read.plan.price)} SAR per month (${read.plan.price} halalas). ` +
        `This creates a new version of plan ${JSON.stringify(read.plan.code)} and retires its current active version.\n`,
    );
  }

  // The subscription mode shows a numeric price override in SAR, after its
  // own checks and before it connects. None, and a run that changes no
  // override, print no such line.
  if ("subscription" in read && read.subscription.override?.halalas) {
    const halalas = read.subscription.override.halalas;
    stderr.write(`founder: price per seat override: ${sarOf(halalas)} SAR per month (${halalas} halalas).\n`);
  }

  // The bank-transfer modes show the amount in SAR, after their checks and
  // before the target line that connect() prints.
  if ("issue" in read) {
    stderr.write(
      `founder: price per seat: ${sarOf(read.issue.price)} SAR per month (${read.issue.price} halalas), for ${read.issue.seats} seats.\n`,
    );
  }
  if ("record" in read) {
    stderr.write(`founder: amount: ${sarOf(read.record.amount)} SAR (${read.record.amount} halalas).\n`);
  }

  // pg emits "error" on the client when its connection drops. With no
  // listener Node would throw that error and print it whole. Every failure
  // is reported by the call that was waiting on it instead.
  client.on("error", () => {});

  const outcome =
    "subscription" in read
      ? await writeSubscription(client, read.subscription)
      : "plan" in read
        ? await writePlan(client, read.plan)
        : "retire" in read
          ? await writeRetire(client, read.retire)
          : "issue" in read
            ? await writeIssue(client, read.issue)
            : "record" in read
              ? await writeRecord(client, read.record)
              : await write(client, read.input);
  // The outcome is printed before the connection is closed, so a slow close
  // can't hold it back.
  if (outcome.exit === 0) stdout.write(`${JSON.stringify(outcome.written)}\n`);
  else stderr.write(`founder: ${outcome.last}\n`);
  await client.end().catch(() => {});
  return outcome.exit;
}

// Set, not process.exit(): the output is flushed before the process ends.
process.exitCode = await main();
