// Founder command (#44): creates a clinic with its owner account, gives an
// existing clinic (such as c1) an owner, or sets an existing clinic's seat
// limit (#109), or creates a plan version or retires one (#128). It is the
// only way to create a clinic for now: there is no self-signup, and the only
// way to enter a plan's price. A person runs it with the database owner's
// login; the app role can't write these tables.
//
//   node scripts/founder.mjs --clinic-name <name> --owner-name <name> [--phone <phone>] [--email <email>]
//   node scripts/founder.mjs --clinic-id <id>     --owner-name <name> [--phone <phone>] [--email <email>]
//   node scripts/founder.mjs --clinic-id <id> --seat-limit <n> --by <name>
//   node scripts/founder.mjs --plan-code <individual|clinic|enterprise> --name-ar <name> --name-en <name> --price-halalas <n> --min-seats <n> --max-seats <n> --report-allowance <n|unlimited> --features <list|none> --public <yes|no>
//   node scripts/founder.mjs --retire-plan <code> --plan-version <n>
//
// The connection is the DATABASE_OWNER_URL variable of the process
// environment and nothing else. No env file is loaded, there is no fallback
// to DATABASE_URL, and the PG* variables (PGHOST, PGUSER, …) are removed from
// this process before pg can read them. The README ("Creating a clinic and
// its owner") shows how to set it for one command without exporting it.
//
// Exit 0: committed. stdout is one line of JSON; stderr has the target line
//         (and, in the plan-version mode, the price in SAR before it).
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
//    the tier and dashboard messages, and the SAR line, which repeats the
//    price and the code by design so the person sees what they typed in SAR
//    before anything is written. That is why the argument parser's own
//    messages aren't printed.
//  - The command creates no table, runs no migration, grants nothing and
//    sets no clinic context: the owner role is not subject to the policies.
//  - In the seat-limit mode it sets one transaction-local setting,
//    mada.seat_limit_by, through set_config(…, true) with the stored --by as
//    a bound parameter. The trigger on clinics (0012) reads it as the actor
//    of the seat_limit_events row it writes.
//  - The plan-version mode creates the next version of a plan code and
//    retires the code's active version in the same transaction. It takes a
//    SHARE ROW EXCLUSIVE lock on the plans table first, so two runs at once
//    take turns and neither loses to the one-active-version index. Its price
//    is a string of ASCII digits in halalas (1 SAR = 100) from the argument to
//    the bound parameter: never a number, never a float, never in SQL text.
//  - The retire mode sets one version's active flag to false and nothing
//    else. A version already retired exits 0 and is not written.

import { randomUUID } from "node:crypto";
import process from "node:process";
import { parseArgs } from "node:util";
import pg from "pg";

const { argv, env, stderr, stdout } = process;

const USAGE = [
  "usage: node scripts/founder.mjs --clinic-name <name> --owner-name <name> [--phone <phone>] [--email <email>]",
  "       node scripts/founder.mjs --clinic-id <id>     --owner-name <name> [--phone <phone>] [--email <email>]",
  "       node scripts/founder.mjs --clinic-id <id> --seat-limit <n> --by <name>",
  "       node scripts/founder.mjs --plan-code <individual|clinic|enterprise> --name-ar <name> --name-en <name> --price-halalas <n> --min-seats <n> --max-seats <n> --report-allowance <n|unlimited> --features <list|none> --public <yes|no>",
  "       node scripts/founder.mjs --retire-plan <code> --plan-version <n>",
  "       Each option once, and at least one of --phone and --email.",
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
 * What a committed run wrote: the success JSON.
 * @typedef {{
 *   clinic: { id: string, name: string, created: boolean },
 *   owner: { id: string, name: string, phone: string | null, email: string | null },
 *   role: string,
 * }} Written
 */

/**
 * What to set in the seat-limit mode, validated.
 * @typedef {{ clinicId: string, limit: number, by: string }} SeatLimitInput
 */

/**
 * What a committed seat-limit run changed: the success JSON. `old` is the
 * value read under FOR UPDATE, before the change.
 * @typedef {{
 *   clinic: { id: string, name: string, created: false },
 *   seatLimit: { old: number, new: number },
 * }} SeatLimitWritten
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
 * @typedef {{ exit: 0, written: Written | SeatLimitWritten | PlanWritten | RetireWritten } | { exit: 1, last: string }} Outcome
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

/** The options of the other two modes, which the seat-limit mode refuses. */
const NOT_WITH_SEAT_LIMIT = /** @type {const} */ (["clinic-name", "owner-name", "phone", "email"]);

/**
 * The seat-limit mode's checks, after the given-twice check. Nothing here
 * touches the database.
 * @param {ReturnType<typeof parse>} values
 * @returns {{ seatLimit: SeatLimitInput } | { problem: string }}
 */
function readSeatLimit(values) {
  if (NOT_WITH_SEAT_LIMIT.some((name) => values[name] !== undefined)) {
    return {
      problem:
        "--seat-limit sets the limit of an existing clinic and can't be combined with " +
        "--clinic-name, --owner-name, --phone or --email.",
    };
  }
  const clinicId = values["clinic-id"]?.[0];
  const limitTyped = values["seat-limit"]?.[0];
  const byTyped = values.by?.[0];
  if (clinicId === undefined || limitTyped === undefined || byTyped === undefined) {
    return { problem: "--seat-limit needs --clinic-id and --by: give all three." };
  }
  // Used as typed.
  if (clinicId === "") return { problem: CLINIC_ID_EMPTY };
  if (!SEAT_LIMIT.test(limitTyped)) {
    return {
      problem: "--seat-limit must be a whole number from 0 to 9999, in ASCII digits with no sign, spaces or leading zeros.",
    };
  }
  const by = storedName(byTyped);
  if (by === null) return { problem: `--by ${NAME_RULE}` };
  return { seatLimit: { clinicId, limit: Number(limitTyped), by } };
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
        "--clinic-name, --clinic-id, --owner-name, --phone, --email, --seat-limit or --by.",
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

/**
 * Reads and validates the arguments. Nothing here touches the database.
 * `--retire-plan` or `--plan-version` selects the retire mode, then any
 * plan-version option selects that mode; `--seat-limit` or `--by` selects
 * the seat-limit mode; otherwise the clinic-and-owner checks run.
 * @param {string[]} args
 * @returns {{ input: Input } | { seatLimit: SeatLimitInput } | { plan: PlanInput } | { retire: RetireInput } | { problem: string }}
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
  if (PLAN_RETIRE_OPTIONS.some((name) => values[name] !== undefined)) return readRetire(values);
  if (PLAN_CREATE_OPTIONS.some((name) => values[name] !== undefined)) return readPlan(values);
  if (values["seat-limit"] !== undefined || values.by !== undefined) return readSeatLimit(values);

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
  if (code === "42P01") {
    return "a table is missing (42P01): this database is not migrated. The server migrates it on its first request.";
  }
  if (code === "42703") {
    return "a column is missing (42703): this database is not migrated. The server migrates it on its first request.";
  }
  if (code === "42501") {
    return "permission denied (42501): DATABASE_OWNER_URL must connect as the role that owns the tables, not as the app role.";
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
 * The seat-limit mode: connects, prints the target line, and sets one
 * clinic's seat_limit in one transaction. The trigger on clinics (0012)
 * records the change in seat_limit_events, with the stored --by as its actor,
 * and records nothing when the value is the same. Never throws: every way it
 * can end is an Outcome.
 * @param {pg.Client} client
 * @param {SeatLimitInput} input
 * @returns {Promise<Outcome>}
 */
async function writeSeatLimit(client, input) {
  const failed = await connect(client);
  if (failed !== null) return failed;

  let commitSent = false;
  try {
    await client.query("BEGIN");
    // Transaction-local: it ends with this transaction.
    await client.query("SELECT set_config('mada.seat_limit_by', $1, true)", [input.by]);
    const found = await client.query("SELECT id, name, seat_limit FROM clinics WHERE id = $1 FOR UPDATE", [
      input.clinicId,
    ]);
    if (found.rows.length === 0) {
      await client.query("ROLLBACK").catch(() => {});
      return noClinic(input.clinicId);
    }
    const [clinic] = found.rows;
    await client.query("UPDATE clinics SET seat_limit = $2 WHERE id = $1", [input.clinicId, input.limit]);

    commitSent = true;
    await client.query("COMMIT");
    return {
      exit: 0,
      written: {
        clinic: { id: clinic.id, name: clinic.name, created: false },
        seatLimit: { old: clinic.seat_limit, new: input.limit },
      },
    };
  } catch (e) {
    if (commitSent) {
      // As in write(): the server may have committed before the failure
      // reached us.
      return {
        exit: 1,
        last:
          `COMMIT failed (${codeOf(e) ?? "no error code"}). It is not known whether the seat limit was changed. ` +
          "Look at the clinic's seat_limit and its last seat_limit_events row before running this again " +
          "(README, Creating a clinic and its owner).",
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

  // pg emits "error" on the client when its connection drops. With no
  // listener Node would throw that error and print it whole. Every failure
  // is reported by the call that was waiting on it instead.
  client.on("error", () => {});

  const outcome =
    "seatLimit" in read
      ? await writeSeatLimit(client, read.seatLimit)
      : "plan" in read
        ? await writePlan(client, read.plan)
        : "retire" in read
          ? await writeRetire(client, read.retire)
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
