import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SERVER_START_MS,
  createTestDb,
  makeDataDir,
  migrate,
  startServer,
  withCleanup,
  withServerOnFreshDb,
  type TestDb,
} from "./pg/harness.mjs";

// T1 and T2 of #30 (8b-2), written before the implementation. They start
// the server on an empty database, let its first request run the
// migrations, and read the result from the Postgres catalog.
//
// T1 was rewritten for #9 (PR 9-0, tests only) to describe the schema after
// 9a: 0001_init.sql followed by 0002_clinics.sql. It is red on main until 9a
// merges, by design.
//
// For #43 (PR 43-0, tests only) its constants gain what 0004_staff.sql
// builds: `staff` and `memberships`. Red on main until 43a merges, by design.
//
// For #45 (PR 45-0, tests only) its constants gain what 0005_login_codes.sql
// builds: `login_codes` and `login_events`, and their four indexes. Red on
// main until 45a merges, by design.
//
// For #46 (PR 46-0, tests only) its constants gain what
// 0006_auth_sessions.sql builds: `auth_sessions`, its unique token hash and
// its two indexes. Red on main until 46a merges, by design.
//
// For #48 (PR 48-0, tests only) its constants gain what
// 0007_session_staff.sql builds: `sessions.staff_id`, nullable text after
// clinic_id, with an FK to staff(id) and no index. Red on main until 48a
// merges, by design: on main `sessions` has no `staff_id`, and its last
// column is `clinic_id`.
//
// For #49 (PR 49-0, tests only) its constants gain what
// 0008_manage_staff.sql builds: `memberships.deactivated_at`, a nullable
// timestamptz with no default, as the table's last column, and no index.
// The ledger gains 0008. Red on main until 49a merges, by design: on main
// `memberships` has no `deactivated_at`.
//
// For #26 (PR 26-0, tests only) its constants gain what
// 0009_invoice_amounts.sql does: `invoices.total` becomes numeric(12,2), NOT
// NULL, with a default whose Number() is 0 (pg returns a numeric as a string
// such as "0.00", so that default is compared by Number()). The ledger gains
// 0009. TABLES_0001 is unchanged: it is what 0001_init.sql builds. Red on main
// until 26a merges, by design: on main `invoices.total` is double precision
// and the ledger stops at 0008.
//
// For #69 (PR 69-0, tests only) the ledger gains 0010_reactivate_staff.sql,
// which adds two functions (staff_reactivate, and staff_add replaced) and no
// table, column or index, so no other constant changes. Red on main until
// 69a merges, by design: on main the ledger stops at 0009.
//
// For #70 (PR 70-0, tests only) its constants gain what
// 0011_staff_events.sql builds: `staff_events`, an append-only record of who
// added, deactivated and reactivated each account, with an identity id, two
// composite FKs to memberships(staff_id, clinic_id) (the account and the
// acting owner) and one index on (staff_id, clinic_id). The ledger gains
// 0011. Red on main until 70a merges, by design: on main there is no
// `staff_events` and the ledger stops at 0010.
//
// For #109 (PR 109-0, tests only) its constants gain what
// 0012_seat_limit.sql builds: `clinics.seat_limit`, an integer NOT NULL
// with default 5 after createdAt, and `seat_limit_events`, an append-only
// record of every clinic's limit as it is set and changed, with an identity
// id, an FK to clinics(id) and no index. The ledger gains 0012. UNIQUE and
// INDEXES are unchanged. Red on main until 109a merges, by design: on main
// `clinics` has no `seat_limit`, there is no `seat_limit_events`, and the
// ledger stops at 0011.
//
// For #110 (PR 110-0, tests only) the ledger gains 0013_seat_enforce.sql,
// which replaces two functions (staff_add and staff_reactivate, to refuse at
// the seat limit) and adds no table, column or index, so no other constant
// changes. Red on main until 110a merges, by design: on main the ledger
// stops at 0012.
//
// For #111 (PR 111-0, tests only) its constants gain what
// 0014_audit_events.sql builds: `audit_events`, an append-only record of who
// opened a patient's data, with an identity id, a nullable session_id, three
// composite FKs (the account to memberships, the patient to patients, the
// session to sessions, each with the row's clinic) and no index. The ledger
// gains 0014. UNIQUE and INDEXES are unchanged. Red on main until 111a
// merges, by design: on main there is no `audit_events` and the ledger stops
// at 0013.
//
// For #112 (PR 112-0, tests only) the ledger gains 0015_audit_changes.sql,
// which replaces the two CHECK constraints of `audit_events` under their own
// names (six more kinds) and adds no table, column, key or index, so no
// other constant changes. Red on main until 112a merges, by design: on main
// the ledger stops at 0014.
//
// For #113 (PR 113-0, tests only) the ledger gains 0016_audit_reads.sql,
// which allows a ninth kind in the two CHECK constraints of `audit_events`
// (audit_opened), grants mada_app SELECT on it and adds one index,
// `audit_events_patient_idx` on (patient_id, clinic_id, at). INDEXES gains
// that index; no table, column or key changes. Red on main until 113a
// merges, by design: on main the index is missing and the ledger stops at
// 0015.
//
// For #128 (PR 128-0, tests only) its constants gain what 0017_plans.sql
// builds: `plans`, the global table of plan versions, with a composite
// primary key (code, version), a unique index on (code) for the one active
// version per code, no foreign key and no other index. The ledger gains
// 0017. FOREIGN_KEYS and INDEXES are unchanged. Red on main until 128a
// merges, by design: on main there is no `plans` and the ledger stops at
// 0016.
//
// For #129 (PR 129-0, tests only) its constants gain what
// 0018_subscriptions.sql builds: `subscriptions` (one row per clinic, primary
// key clinic_id) and `subscription_events` (an append-only record with
// jsonb old and new values and an identity id). PRIMARY_KEYS gains both,
// FOREIGN_KEYS gains three (the clinic of each table, and the plan version
// of a subscription), the ledger gains 0018 ("eighteen"). INDEXES and UNIQUE
// are unchanged. Red on main until 129a merges, by design: on main neither
// table exists and the ledger stops at 0017.
//
// For #130 (PR 130-0, tests only) `seat_limit_events` gains a last column,
// `source` (text, NOT NULL, no default), and the ledger gains 0019
// ("nineteen"). Red on main until 130a merges, by design: on main the column
// doesn't exist and the ledger stops at 0018.
//
// For #132 (PR 132-0, tests only) the ledger gains 0020_audit_export.sql
// ("twenty"), which replaces two CHECK constraints of audit_events and adds no
// table, column or index, so no other constant changes. Red on main until 132a
// merges, by design: on main the ledger stops at 0019.
//
// For #134 (PR 134-0, tests only) the ledger gains 0021_trial.sql
// ("twenty-one"), which replaces two functions and adds no table, column or
// index, so no other constant changes. Red on main until 134a merges, by
// design: on main the ledger stops at 0020.
//
// For #136 (PR 136-0, tests only) its constants gain what
// 0022_subscription_invoices.sql builds: `subscription_invoices`,
// `subscription_invoice_lines` and `subscription_invoice_attempts` (an
// identity bigint id). PRIMARY_KEYS gains three, FOREIGN_KEYS gains five
// (three `clinic_id → clinics(id)` and two composite, `(invoice_number,
// clinic_id) → subscription_invoices(number, clinic_id)`), UNIQUE gains
// `subscription_invoices(number, clinic_id)` and
// `subscription_invoice_attempts(method, reference)`, and the ledger gains
// 0022 ("twenty-two"). INDEXES is unchanged. #136 (PR 136-0): red on main
// until 136a merges, by design.
//
// For #138 (PR 138a-0, tests only) its constants gain what 0023_checkout.sql
// builds: `subscription_checkouts`, `subscription_cards` and
// `subscription_card_tokens`. PRIMARY_KEYS gains three, FOREIGN_KEYS gains
// seven (checkouts: clinic, invoice, plan, started_by; cards: clinic and the
// composite checkout; tokens: clinic), UNIQUE gains
// `subscription_checkouts(payment_id, clinic_id)`, and the ledger gains 0023
// ("twenty-three"). INDEXES is unchanged. #138 (PR 138a-0): red on main until
// 138a merges, by design.
//
// For #139 (PR 139a-0, tests only) its constants gain what 0024_renewals.sql
// builds: `subscription_renewals` and `payment_webhook_events`. PRIMARY_KEYS
// gains two, FOREIGN_KEYS gains three (renewals: clinic and the composite
// invoice; webhooks: clinic), UNIQUE gains `subscription_renewals(invoice_number)`
// and `subscription_renewals(key_prefix)`, and the ledger gains 0024
// ("twenty-four"). INDEXES is unchanged. #139 (PR 139a-0): red on main until
// 139a merges, by design.
//
// For #141 (PR 141a-0, tests only) its constants gain what 0027_plan_changes.sql
// builds: `subscription_changes` (id identity; clinic, kind, period end, the
// from-plan and its seats, the nullable to-plan, seats and invoice, the
// requester and the time). PRIMARY_KEYS gains one, FOREIGN_KEYS gains five
// (clinic, the two plan pairs, the composite invoice, the requester), UNIQUE
// gains `subscription_changes(invoice_number)`, and the ledger gains 0027
// ("twenty-seven"). INDEXES is unchanged. Red on main until 141a merges, by
// design.
//
// For #141 (PR 141b-0, tests only) the ledger gains 0028 ("twenty-eight"):
// 0028_plan_change_payment.sql adds two functions and no table, column or
// key. Red on main until 141b merges, by design.
//
// For #142 (PR 142a-0, tests only) its constants gain what
// 0029_cancellations.sql builds: `subscription_cancellations` (id identity;
// clinic, kind, period end, the nullable requester and the time). PRIMARY_KEYS
// gains one, FOREIGN_KEYS gains two (clinic, requester), and the ledger gains
// 0029 ("twenty-nine"). UNIQUE and INDEXES are unchanged. Red on main until
// 142a merges, by design.
//
// For #199 (PR 199-0, tests only) the ledger gains 0030 ("thirty"):
// 0030_charge_attempt_method.sql replaces four functions (renewal_due,
// renewal_begin, renewal_pay_begin and checkout_begin) and adds no table,
// column or key. Red on main until 199a merges, by design.
//
// For #143 (PR 143a-0, tests only) its constants gain what
// 0031_bank_transfers.sql builds: `subscription_bank_invoices` and
// `subscription_bank_transfers`, and a nullable text `actor` as the last
// column of `subscription_events`. PRIMARY_KEYS gains two, FOREIGN_KEYS the
// seven of D2, UNIQUE one, and the ledger gains 0031 ("thirty-one"). INDEXES
// are unchanged. Red on main until 143a merges, by design.
//
// For #143 (PR 143b-0, tests only) the ledger gains 0032
// ("thirty-two"): 0032_enterprise_no_card.sql replaces three functions
// (renewal_due, renewal_begin and checkout_begin) and adds no table, column
// or key. Red on main until 143b merges, by design.
//
// For #144 (PR 144a-0, tests only) its constants gain what
// 0033_report_allowance.sql builds: `report_generations` (id identity;
// clinic, kind, period start, status, the reservation time, its expiry and
// the nullable settle time). PRIMARY_KEYS gains one, FOREIGN_KEYS one
// (clinic), INDEXES one (`report_generations_period_idx`), and the ledger
// gains 0033 ("thirty-three"). UNIQUE is unchanged. Red on main until 144a
// merges, by design.

/** A column: its type as `format_type` prints it, NOT NULL, and the value its default produces. */
type Col = { type: string; notNull: boolean; default?: string | number; identity?: true };

const text = (def?: string): Col => ({ type: "text", notNull: true, ...(def === undefined ? {} : { default: def }) });
const int = (def?: number): Col => ({ type: "integer", notNull: true, ...(def === undefined ? {} : { default: def }) });
const nullableText: Col = { type: "text", notNull: false };
const nullableInt: Col = { type: "integer", notNull: false };
const tz: Col = { type: "timestamp with time zone", notNull: true };
const nullableTz: Col = { type: "timestamp with time zone", notNull: false };

/**
 * Today's SQLite schema (lib/server/db.ts at 0121936) with the four
 * later-added columns folded in, mapped as the spec says: TEXT → text,
 * INTEGER → integer, REAL → double precision. Columns are in table order:
 * `SELECT *` rows reach the API as they are, so the order is part of the
 * response. A primary-key column is NOT NULL, which Postgres enforces.
 *
 * `inventory.seq` is the one new column, and the only one whose place in the
 * table isn't fixed (`listInventory` names its columns). The spec doesn't say
 * `integer` or `bigint`, or ALWAYS or BY DEFAULT, so either is accepted.
 *
 * This is what 0001_init.sql builds; TABLES below adds 0002_clinics.sql.
 */
const TABLES_0001: Record<string, Record<string, Col>> = {
  patients: {
    id: text(),
    name: text(),
    phone: text(""),
    fileNo: text(""),
    age: nullableInt,
    sex: text(""),
    caseKey: text(),
    complaint: text(""),
    status: text("نشط"),
    createdAt: text(),
  },
  appointments: {
    id: text(),
    patientId: text(),
    date: text(),
    time: text(),
    type: text(),
    status: text("محجوز"),
  },
  invoices: {
    id: text(),
    patientId: text(),
    date: text(),
    items: text("[]"),
    total: { type: "double precision", notNull: true, default: 0 },
    paid: int(0),
  },
  inventory: {
    id: text(),
    name: text(),
    qty: int(0),
    min: int(0),
    unit: text("قطعة"),
  },
  sessions: {
    id: text(),
    patientId: text(),
    status: text("draft"),
    therapistName: text(""),
    step: int(0),
    dialogue: text(""),
    assessment: text(""),
    dx: text(""),
    date: text(),
    sessionsCount: text(""),
    frequency: text(""),
    home: text(""),
    follow: text(""),
    pain: text(""),
    advice: text(""),
    planNotes: text(""),
    selected: text("{}"),
    suggestedDx: text("[]"),
    report: text(""),
    sealed: int(0),
    sealDate: text(""),
    handoutToken: text(),
    consentAt: nullableText,
    createdAt: text(),
    updatedAt: text(),
    finishedAt: nullableText,
  },
  recordings: {
    id: text(),
    sessionId: text(),
    mime: text(""),
    startedAt: text(),
  },
  segments: {
    recordingId: text(),
    seq: int(),
    status: text("uploaded"),
    text: text(""),
    error: text(""),
    bytes: int(0),
    preferred: text(""),
    provider: text(""),
    note: text(""),
    createdAt: text(),
    updatedAt: text(),
  },
  adherence: {
    sessionId: text(),
    day: text(),
    exIdx: int(),
    done: int(1),
    updatedAt: text(),
  },
  pain_logs: {
    sessionId: text(),
    day: text(),
    pain: int(),
    updatedAt: text(),
  },
};

/** The nine clinic-scoped tables: every table 0001_init.sql builds (#9). */
const CLINIC_SCOPED = Object.keys(TABLES_0001);

/**
 * After 9a (#9): a `clinics` table, and `clinic_id text NOT NULL` with no
 * default as the last column of each of the nine tables. Without a default,
 * an insert that forgets the clinic fails instead of landing in `c1`.
 */
const TABLES: Record<string, Record<string, Col>> = {
  clinics: {
    id: text(),
    name: text(),
    createdAt: text(),
    // 0012_seat_limit.sql (#109): the clinic's seat limit, 5 unless set.
    seat_limit: int(5),
  },
  ...Object.fromEntries(
    Object.entries(TABLES_0001).map(([table, cols]) => [table, { ...cols, clinic_id: text() }]),
  ),
  // 0007_session_staff.sql (#48): the account that created the session, after
  // clinic_id. Nullable with no default: sessions from before #48 have none.
  sessions: { ...TABLES_0001.sessions, clinic_id: text(), staff_id: nullableText },
  // 0009_invoice_amounts.sql (#26): total is an exact decimal at scale 2.
  // Its default is compared by Number() in T1.
  invoices: {
    ...TABLES_0001.invoices,
    total: { type: "numeric(12,2)", notNull: true, default: 0 },
    clinic_id: text(),
  },
  // 0004_staff.sql (#43): an account, and its link to one clinic. Neither
  // has a default; phone and email are nullable (at least one is set).
  staff: {
    id: text(),
    name: text(),
    phone: nullableText,
    email: nullableText,
    createdAt: text(),
  },
  memberships: {
    staff_id: text(),
    clinic_id: text(),
    role: text(),
    createdAt: text(),
    // 0008_manage_staff.sql (#49): when the membership was deactivated. NULL
    // means active; no default, so existing accounts stay active.
    deactivated_at: nullableTz,
  },
  // 0005_login_codes.sql (#45): a login code's hash and lifetime, and the
  // ledger of requests and failed attempts the caps count. No defaults; only
  // used_at is nullable.
  login_codes: {
    id: { type: "bigint", notNull: true, identity: true },
    staff_id: text(),
    code_hash: text(),
    created_at: tz,
    expires_at: tz,
    used_at: nullableTz,
  },
  login_events: {
    id: { type: "bigint", notNull: true, identity: true },
    kind: text(),
    identifier: text(),
    ip: text(),
    at: tz,
  },
  // 0006_auth_sessions.sql (#46): a signed-in session, stored only as the
  // hash of its token, with its lifetime. No defaults; only revoked_at is
  // nullable. No clinic_id: the clinic comes from memberships on each lookup.
  auth_sessions: {
    id: { type: "bigint", notNull: true, identity: true },
    token_hash: text(),
    staff_id: text(),
    created_at: tz,
    expires_at: tz,
    revoked_at: nullableTz,
  },
  // 0011_staff_events.sql (#70): one row per add, deactivation and
  // reactivation, with the acting owner and the time. No defaults besides
  // the identity id; nothing is nullable.
  staff_events: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    staff_id: text(),
    kind: text(),
    actor_id: text(),
    at: tz,
  },
  // 0012_seat_limit.sql (#109): one row per clinic created and per change
  // of its seat limit, written by a trigger. old_limit is NULL for a new
  // clinic; nothing else is nullable, and no default besides the identity id.
  seat_limit_events: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    old_limit: nullableInt,
    new_limit: int(),
    actor: text(),
    db_role: text(),
    at: tz,
    // 0019_seat_limit_follows_subscription.sql (#130, PR 130-0): the last
    // column, NOT NULL, no default. Red on main until 130a merges, by design.
    source: text(),
  },
  // 0014_audit_events.sql (#111): one row per open of a patient's data, with
  // the account, the patient, what was opened and the time. session_id is
  // NULL for a patient open; nothing else is nullable, and no default
  // besides the identity id.
  audit_events: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    staff_id: text(),
    patient_id: text(),
    kind: text(),
    session_id: nullableText,
    at: tz,
  },
  // #128 (PR 128-0): 0017_plans.sql. A global table: no clinic_id, no RLS.
  plans: {
    code: text(),
    version: int(),
    name_ar: text(),
    name_en: text(),
    price_per_seat_halalas: int(),
    min_seats: int(),
    max_seats: int(),
    report_allowance_per_seat: nullableInt,
    features: { type: "text[]", notNull: true },
    active: { type: "boolean", notNull: true },
    public: { type: "boolean", notNull: true },
    created_at: tz,
  },
  // #129 (PR 129-0): 0018_subscriptions.sql. The current subscription of a
  // clinic; plan_code and plan_version are both set or both NULL, and no
  // column has a default.
  subscriptions: {
    clinic_id: text(),
    status: text(),
    plan_code: nullableText,
    plan_version: nullableInt,
    seats: int(),
    price_per_seat_override_halalas: nullableInt,
    current_period_start: tz,
    current_period_end: nullableTz,
    reason: nullableText,
  },
  // #129 (PR 129-0): its append-only history. old_values is NULL for the
  // first row of a clinic; no default besides the identity id.
  subscription_events: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    cause: text(),
    old_values: { type: "jsonb", notNull: false },
    new_values: { type: "jsonb", notNull: true },
    db_role: text(),
    at: tz,
    // #143 (PR 143a-0): red on main until 143a merges, by design. Who ran
    // the change; NULL for every row written before 0031 and by every writer
    // that doesn't name one.
    actor: nullableText,
  },
  // #136 (PR 136-0): red on main until 136a merges, by design.
  // 0022_subscription_invoices.sql: what Mada asks a clinic to pay. No default.
  subscription_invoices: {
    number: int(),
    clinic_id: text(),
    period_start: tz,
    period_end: tz,
    subtotal_halalas: int(),
    vat_rate_basis_points: int(),
    vat_halalas: int(),
    total_halalas: int(),
    status: text(),
    issued_at: tz,
    paid_at: nullableTz,
    voided_at: nullableTz,
    void_reason: nullableText,
  },
  // #136 (PR 136-0): its lines.
  subscription_invoice_lines: {
    invoice_number: int(),
    clinic_id: text(),
    line_no: int(),
    kind: text(),
    description: text(),
    quantity: int(),
    unit_price_halalas: int(),
    amount_halalas: int(),
  },
  // #136 (PR 136-0): its payment attempts; the reference may be NULL while pending.
  subscription_invoice_attempts: {
    id: { type: "bigint", notNull: true, identity: true },
    invoice_number: int(),
    clinic_id: text(),
    method: text(),
    reference: nullableText,
    amount_halalas: int(),
    status: text(),
    failure_code: nullableText,
    started_at: tz,
    finished_at: nullableTz,
  },
  // #138 (PR 138a-0): red on main until 138a merges, by design.
  // 0023_checkout.sql: one row per hosted payment, immutable. No default.
  subscription_checkouts: {
    payment_id: text(),
    clinic_id: text(),
    invoice_number: int(),
    plan_code: text(),
    plan_version: int(),
    seats: int(),
    started_by: text(),
    redirect_url: text(),
    created_at: tz,
  },
  // #138 (PR 138a-0): the masked card, one per clinic.
  subscription_cards: {
    clinic_id: text(),
    payment_id: text(),
    brand: text(),
    last4: text(),
    exp_month: int(),
    exp_year: int(),
    saved_at: tz,
  },
  // #138 (PR 138a-0): the card token, unreadable by the app role.
  subscription_card_tokens: {
    clinic_id: text(),
    token: text(),
    saved_at: tz,
  },
  // #139 (PR 139a-0): red on main until 139a merges, by design.
  // 0024_renewals.sql: one row per renewed period, immutable. No default.
  subscription_renewals: {
    clinic_id: text(),
    period_start: tz,
    invoice_number: int(),
    key_prefix: text(),
    created_at: tz,
  },
  // #141 (PR 141a-0): red on main until 141a merges, by design.
  // 0027_plan_changes.sql: one row per owner request, immutable. No default
  // besides the identity.
  subscription_changes: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    kind: text(),
    period_end: tz,
    from_plan_code: text(),
    from_plan_version: int(),
    from_seats: int(),
    to_plan_code: nullableText,
    to_plan_version: nullableInt,
    to_seats: nullableInt,
    invoice_number: nullableInt,
    requested_by: text(),
    created_at: tz,
  },
  // #142 (PR 142a-0): red on main until 142a merges, by design.
  // 0029_cancellations.sql: one row per cancel, undo or card removal,
  // immutable. No default besides the identity.
  subscription_cancellations: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    kind: text(),
    period_end: tz,
    requested_by: nullableText,
    created_at: tz,
  },
  // #143 (PR 143a-0): red on main until 143a merges, by design.
  // 0031_bank_transfers.sql: one row per enterprise invoice, immutable. No
  // default.
  subscription_bank_invoices: {
    invoice_number: int(),
    clinic_id: text(),
    kind: text(),
    plan_code: text(),
    plan_version: int(),
    seats: int(),
    issued_by: text(),
    created_at: tz,
  },
  // #143 (PR 143a-0): one row per paid bank invoice, immutable. attempt_id is
  // a plain bigint (it names the attempt; it is not an identity). No default.
  subscription_bank_transfers: {
    attempt_id: { type: "bigint", notNull: true },
    invoice_number: int(),
    clinic_id: text(),
    received_on: { type: "date", notNull: true },
    recorded_by: text(),
    created_at: tz,
  },
  // #144 (PR 144a-0): red on main until 144a merges, by design.
  // 0033_report_allowance.sql: one row per report reservation. No default
  // besides the identity; settled_at is NULL while the row is reserved.
  report_generations: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    kind: text(),
    period_start: tz,
    status: text(),
    reserved_at: tz,
    expires_at: tz,
    settled_at: nullableTz,
  },
  // #267 (PR 267-0): red on main until 267a merges, by design.
  // 0034_clinic_profile.sql: a clinic's phone and address, and one row per
  // change. The old phone and address are NULL on a clinic's first save.
  clinic_profiles: {
    clinic_id: text(),
    phone: text(),
    address: text(),
  },
  clinic_profile_events: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    actor_id: text(),
    old_name: text(),
    new_name: text(),
    old_phone: nullableText,
    new_phone: text(),
    old_address: nullableText,
    new_address: text(),
    at: tz,
  },
  // 0035_clinic_logo.sql #268 (PR 268-0): red on main until 268a merges, by design.
  // The clinic's logo, and one row per change with the old and new hashes.
  clinic_logos: {
    clinic_id: text(),
    content_type: text(),
    image: { type: "bytea", notNull: true },
  },
  clinic_logo_events: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    actor_id: text(),
    old_sha256: nullableText,
    new_sha256: nullableText,
    at: tz,
  },
  // 0036_clinic_signup.sql #271 (PR 271-0): red on main until 271a merges, by design.
  // A sign-up code's hash and lifetime, and the terms each new clinic accepted.
  signup_codes: {
    id: { type: "bigint", notNull: true, identity: true },
    email: text(),
    code_hash: text(),
    created_at: tz,
    expires_at: tz,
    used_at: nullableTz,
  },
  terms_acceptances: {
    id: { type: "bigint", notNull: true, identity: true },
    clinic_id: text(),
    staff_id: text(),
    version: text(),
    accepted_at: tz,
  },
  // #139 (PR 139a-0): one row per verified provider event.
  payment_webhook_events: {
    event_id: text(),
    type: text(),
    payment_id: text(),
    amount_halalas: int(),
    occurred_at: nullableTz,
    clinic_id: nullableText,
    received_at: tz,
    last_received_at: tz,
    deliveries: int(),
    outcome: nullableText,
    processed_at: nullableTz,
  },
};

const PRIMARY_KEYS: Record<string, string[]> = {
  clinics: ["id"],
  staff: ["id"],
  memberships: ["staff_id", "clinic_id"],
  login_codes: ["id"],
  login_events: ["id"],
  auth_sessions: ["id"],
  staff_events: ["id"],
  seat_limit_events: ["id"],
  audit_events: ["id"],
  // #128 (PR 128-0).
  plans: ["code", "version"],
  // #129 (PR 129-0).
  subscriptions: ["clinic_id"],
  subscription_events: ["id"],
  // #136 (PR 136-0): red on main until 136a merges, by design.
  subscription_invoices: ["number"],
  subscription_invoice_lines: ["invoice_number", "line_no"],
  subscription_invoice_attempts: ["id"],
  // #138 (PR 138a-0): red on main until 138a merges, by design.
  subscription_checkouts: ["payment_id"],
  subscription_cards: ["clinic_id"],
  subscription_card_tokens: ["clinic_id"],
  // #139 (PR 139a-0): red on main until 139a merges, by design.
  subscription_renewals: ["clinic_id", "period_start"],
  payment_webhook_events: ["event_id"],
  // #141 (PR 141a-0): red on main until 141a merges, by design.
  subscription_changes: ["id"],
  // #142 (PR 142a-0): red on main until 142a merges, by design.
  subscription_cancellations: ["id"],
  // #143 (PR 143a-0): red on main until 143a merges, by design.
  subscription_bank_invoices: ["invoice_number"],
  subscription_bank_transfers: ["attempt_id"],
  // #144 (PR 144a-0): red on main until 144a merges, by design.
  report_generations: ["id"],
  // #267 (PR 267-0): red on main until 267a merges, by design.
  clinic_profiles: ["clinic_id"],
  clinic_profile_events: ["id"],
  // #268 (PR 268-0): red on main until 268a merges, by design.
  clinic_logos: ["clinic_id"],
  clinic_logo_events: ["id"],
  // #271 (PR 271-0): red on main until 271a merges, by design.
  signup_codes: ["id"],
  terms_acceptances: ["id"],
  patients: ["id"],
  appointments: ["id"],
  invoices: ["id"],
  inventory: ["id"],
  sessions: ["id"],
  recordings: ["id"],
  segments: ["recordingId", "seq"],
  adherence: ["sessionId", "day", "exIdx"],
  pain_logs: ["sessionId", "day"],
};

const NO_ACTION = "on delete no action on update no action";

/**
 * `table(columns) → table(columns)`, with no ON DELETE / ON UPDATE action, as
 * today. After 9a (#9) there are three kinds:
 *  - the seven single-column FKs from 0001, which stay;
 *  - `clinic_id → clinics(id)` on each of the nine tables;
 *  - seven composite FKs, (parent id, clinic_id) → parent(id, clinic_id), so a
 *    child row can't belong to a different clinic than its parent.
 */
const FOREIGN_KEYS = [
  `adherence(sessionId) → sessions(id) ${NO_ACTION}`,
  `appointments(patientId) → patients(id) ${NO_ACTION}`,
  `invoices(patientId) → patients(id) ${NO_ACTION}`,
  `pain_logs(sessionId) → sessions(id) ${NO_ACTION}`,
  `recordings(sessionId) → sessions(id) ${NO_ACTION}`,
  `segments(recordingId) → recordings(id) ${NO_ACTION}`,
  `sessions(patientId) → patients(id) ${NO_ACTION}`,

  ...CLINIC_SCOPED.map((table) => `${table}(clinic_id) → clinics(id) ${NO_ACTION}`),

  `appointments(patientId, clinic_id) → patients(id, clinic_id) ${NO_ACTION}`,
  `invoices(patientId, clinic_id) → patients(id, clinic_id) ${NO_ACTION}`,
  `sessions(patientId, clinic_id) → patients(id, clinic_id) ${NO_ACTION}`,
  `recordings(sessionId, clinic_id) → sessions(id, clinic_id) ${NO_ACTION}`,
  `segments(recordingId, clinic_id) → recordings(id, clinic_id) ${NO_ACTION}`,
  `adherence(sessionId, clinic_id) → sessions(id, clinic_id) ${NO_ACTION}`,
  `pain_logs(sessionId, clinic_id) → sessions(id, clinic_id) ${NO_ACTION}`,

  // 0004_staff.sql (#43).
  `memberships(staff_id) → staff(id) ${NO_ACTION}`,
  `memberships(clinic_id) → clinics(id) ${NO_ACTION}`,

  // 0005_login_codes.sql (#45).
  `login_codes(staff_id) → staff(id) ${NO_ACTION}`,

  // 0006_auth_sessions.sql (#46).
  `auth_sessions(staff_id) → staff(id) ${NO_ACTION}`,

  // 0007_session_staff.sql (#48).
  `sessions(staff_id) → staff(id) ${NO_ACTION}`,

  // 0011_staff_events.sql (#70): the account, and the acting owner, are
  // members of the event's clinic.
  `staff_events(staff_id, clinic_id) → memberships(staff_id, clinic_id) ${NO_ACTION}`,
  `staff_events(actor_id, clinic_id) → memberships(staff_id, clinic_id) ${NO_ACTION}`,

  // 0012_seat_limit.sql (#109): each event's clinic.
  `seat_limit_events(clinic_id) → clinics(id) ${NO_ACTION}`,

  // 0014_audit_events.sql (#111): the account is a member of the row's
  // clinic, and the patient and the session belong to it.
  `audit_events(staff_id, clinic_id) → memberships(staff_id, clinic_id) ${NO_ACTION}`,
  `audit_events(patient_id, clinic_id) → patients(id, clinic_id) ${NO_ACTION}`,
  `audit_events(session_id, clinic_id) → sessions(id, clinic_id) ${NO_ACTION}`,

  // 0018_subscriptions.sql (#129, PR 129-0): each subscription's clinic and
  // plan version, and each event's clinic.
  `subscriptions(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscriptions(plan_code, plan_version) → plans(code, version) ${NO_ACTION}`,
  `subscription_events(clinic_id) → clinics(id) ${NO_ACTION}`,

  // 0022_subscription_invoices.sql (#136, PR 136-0): red on main until 136a
  // merges, by design. Each table's clinic, and the composite keys that
  // keep a line or an attempt in its invoice's clinic.
  `subscription_invoices(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_invoice_lines(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_invoice_lines(invoice_number, clinic_id) → subscription_invoices(number, clinic_id) ${NO_ACTION}`,
  `subscription_invoice_attempts(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_invoice_attempts(invoice_number, clinic_id) → subscription_invoices(number, clinic_id) ${NO_ACTION}`,

  // 0023_checkout.sql (#138, PR 138a-0): red on main until 138a merges, by
  // design. A checkout's clinic, invoice (composite, so it stays in the
  // invoice's clinic), plan version and starter; a card's clinic and its
  // checkout (composite); a token's clinic.
  `subscription_checkouts(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_checkouts(invoice_number, clinic_id) → subscription_invoices(number, clinic_id) ${NO_ACTION}`,
  `subscription_checkouts(plan_code, plan_version) → plans(code, version) ${NO_ACTION}`,
  `subscription_checkouts(started_by) → staff(id) ${NO_ACTION}`,
  `subscription_cards(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_cards(payment_id, clinic_id) → subscription_checkouts(payment_id, clinic_id) ${NO_ACTION}`,
  `subscription_card_tokens(clinic_id) → clinics(id) ${NO_ACTION}`,

  // 0024_renewals.sql (#139, PR 139a-0): red on main until 139a merges, by
  // design. A renewal's clinic and its invoice (composite, so it stays in the
  // invoice's clinic); a webhook event's matched clinic.
  `subscription_renewals(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_renewals(invoice_number, clinic_id) → subscription_invoices(number, clinic_id) ${NO_ACTION}`,
  `payment_webhook_events(clinic_id) → clinics(id) ${NO_ACTION}`,

  // 0027_plan_changes.sql #141 (PR 141a-0): red on main until 141a merges,
  // by design. A change's clinic, its from-plan and to-plan versions, its
  // invoice (composite, so it stays in the invoice's clinic) and its
  // requester.
  `subscription_changes(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_changes(from_plan_code, from_plan_version) → plans(code, version) ${NO_ACTION}`,
  `subscription_changes(to_plan_code, to_plan_version) → plans(code, version) ${NO_ACTION}`,
  `subscription_changes(invoice_number, clinic_id) → subscription_invoices(number, clinic_id) ${NO_ACTION}`,
  `subscription_changes(requested_by) → staff(id) ${NO_ACTION}`,

  // 0029_cancellations.sql #142 (PR 142a-0): red on main until 142a merges,
  // by design. A cancellation row's clinic and its requester.
  `subscription_cancellations(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_cancellations(requested_by) → staff(id) ${NO_ACTION}`,

  // 0031_bank_transfers.sql #143 (PR 143a-0): red on main until 143a merges,
  // by design. A bank invoice's clinic, its invoice (composite, so it stays
  // in the invoice's clinic) and its plan version; a transfer's attempt,
  // clinic, bank invoice and invoice (composite).
  `subscription_bank_invoices(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_bank_invoices(invoice_number, clinic_id) → subscription_invoices(number, clinic_id) ${NO_ACTION}`,
  `subscription_bank_invoices(plan_code, plan_version) → plans(code, version) ${NO_ACTION}`,
  `subscription_bank_transfers(attempt_id) → subscription_invoice_attempts(id) ${NO_ACTION}`,
  `subscription_bank_transfers(clinic_id) → clinics(id) ${NO_ACTION}`,
  `subscription_bank_transfers(invoice_number) → subscription_bank_invoices(invoice_number) ${NO_ACTION}`,
  `subscription_bank_transfers(invoice_number, clinic_id) → subscription_invoices(number, clinic_id) ${NO_ACTION}`,

  // 0033_report_allowance.sql #144 (PR 144a-0): red on main until 144a merges,
  // by design. A reservation's clinic.
  `report_generations(clinic_id) → clinics(id) ${NO_ACTION}`,

  // 0034_clinic_profile.sql #267 (PR 267-0): red on main until 267a merges, by design.
  // Each profile's and event's clinic, and the event's actor in that clinic.
  `clinic_profiles(clinic_id) → clinics(id) ${NO_ACTION}`,
  `clinic_profile_events(clinic_id) → clinics(id) ${NO_ACTION}`,
  `clinic_profile_events(actor_id, clinic_id) → memberships(staff_id, clinic_id) ${NO_ACTION}`,

  // 0035_clinic_logo.sql #268 (PR 268-0): red on main until 268a merges, by design.
  // Each logo's and event's clinic, and the event's actor in that clinic.
  `clinic_logos(clinic_id) → clinics(id) ${NO_ACTION}`,
  `clinic_logo_events(clinic_id) → clinics(id) ${NO_ACTION}`,
  `clinic_logo_events(actor_id, clinic_id) → memberships(staff_id, clinic_id) ${NO_ACTION}`,

  // 0036_clinic_signup.sql #271 (PR 271-0): red on main until 271a merges, by design.
  // The account that accepted the terms is a member of that clinic.
  `terms_acceptances(staff_id, clinic_id) → memberships(staff_id, clinic_id) ${NO_ACTION}`,
].sort();

/**
 * Uniqueness beyond the primary keys, as a constraint or a unique index.
 * 9a (#9) adds UNIQUE(id, clinic_id) on the three parents of the composite FKs.
 * 0004 (#43) adds a unique phone and email per account, and the one-clinic
 * rule, UNIQUE(staff_id) on memberships. 0006 (#46) adds a unique token
 * hash per session.
 */
const UNIQUE = [
  "sessions(handoutToken)",
  "patients(id, clinic_id)",
  "sessions(id, clinic_id)",
  "recordings(id, clinic_id)",
  "staff(phone)",
  "staff(email)",
  "memberships(staff_id)",
  "auth_sessions(token_hash)",
  // #128 (PR 128-0): the partial unique index plans_one_active_per_code.
  "plans(code)",
  // #136 (PR 136-0): red on main until 136a merges, by design.
  "subscription_invoices(number, clinic_id)",
  "subscription_invoice_attempts(method, reference)",
  // #138 (PR 138a-0): red on main until 138a merges, by design.
  "subscription_checkouts(payment_id, clinic_id)",
  // #139 (PR 139a-0): red on main until 139a merges, by design.
  "subscription_renewals(invoice_number)",
  "subscription_renewals(key_prefix)",
  // #141 (PR 141a-0): red on main until 141a merges, by design.
  "subscription_changes(invoice_number)",
  // #143 (PR 143a-0): red on main until 143a merges, by design.
  "subscription_bank_transfers(invoice_number)",
].sort();

/** The thirty-six migrations, in the order the runner applies them. */
const LEDGER = [
  "0001_init.sql",
  "0002_clinics.sql",
  "0003_rls.sql",
  "0004_staff.sql",
  "0005_login_codes.sql",
  "0006_auth_sessions.sql",
  "0007_session_staff.sql",
  "0008_manage_staff.sql",
  "0009_invoice_amounts.sql",
  "0010_reactivate_staff.sql",
  "0011_staff_events.sql",
  "0012_seat_limit.sql",
  "0013_seat_enforce.sql",
  "0014_audit_events.sql",
  "0015_audit_changes.sql",
  "0016_audit_reads.sql",
  // #128 (PR 128-0): red on main until 128a merges, by design.
  "0017_plans.sql",
  // #129 (PR 129-0): red on main until 129a merges, by design.
  "0018_subscriptions.sql",
  // #130 (PR 130-0): red on main until 130a merges, by design.
  "0019_seat_limit_follows_subscription.sql",
  // #132 (PR 132-0): red on main until 132a merges, by design.
  "0020_audit_export.sql",
  // #134 (PR 134-0): red on main until 134a merges, by design.
  "0021_trial.sql",
  // #136 (PR 136-0): red on main until 136a merges, by design.
  "0022_subscription_invoices.sql",
  // #138 (PR 138a-0): red on main until 138a merges, by design.
  "0023_checkout.sql",
  // #139 (PR 139a-0): red on main until 139a merges, by design.
  "0024_renewals.sql",
  // #140 (PR 140a-0): red on main until 140a merges, by design.
  "0025_renewal_retries.sql",
  // #140 (PR 140b-0): red on main until 140b merges, by design.
  "0026_renewal_payment.sql",
  // #141 (PR 141a-0): red on main until 141a merges, by design.
  "0027_plan_changes.sql",
  // #141 (PR 141b-0): red on main until 141b merges, by design.
  "0028_plan_change_payment.sql",
  // #142 (PR 142a-0): red on main until 142a merges, by design.
  "0029_cancellations.sql",
  // #199 (PR 199-0): red on main until 199a merges, by design.
  "0030_charge_attempt_method.sql",
  // #143 (PR 143a-0): red on main until 143a merges, by design.
  "0031_bank_transfers.sql",
  // #143 (PR 143b-0): red on main until 143b merges, by design.
  "0032_enterprise_no_card.sql",
  // #144 (PR 144a-0): red on main until 144a merges, by design.
  "0033_report_allowance.sql",
  // #267 (PR 267-0): red on main until 267a merges, by design.
  "0034_clinic_profile.sql",
  // #268 (PR 268-0): red on main until 268a merges, by design.
  "0035_clinic_logo.sql",
  // #271 (PR 271-0): red on main until 271a merges, by design.
  "0036_clinic_signup.sql",
];

/**
 * Indexes that back no constraint, in sorted order: the three from 0001, the
 * four 0005 (#45) adds for the account's codes, the two caps and the prune,
 * the two 0006 (#46) adds for the prune and an account's sessions, the one
 * 0011 (#70) adds for an account's events, and the one 0016 (#113) adds for
 * a patient's audit rows.
 */
const INDEXES = [
  "audit_events_patient_idx: audit_events(patient_id, clinic_id, at)",
  "auth_sessions_expires_at_idx: auth_sessions(expires_at)",
  "auth_sessions_staff_id_idx: auth_sessions(staff_id)",
  "idx_appts_date: appointments(date)",
  "idx_segments_status: segments(status)",
  "idx_sessions_patient: sessions(patientId)",
  "login_codes_staff_id_idx: login_codes(staff_id)",
  "login_events_at_idx: login_events(at)",
  "login_events_identifier_idx: login_events(kind, identifier, at)",
  "login_events_ip_idx: login_events(kind, ip, at)",
  // #144 (PR 144a-0): red on main until 144a merges, by design.
  "report_generations_period_idx: report_generations(clinic_id, period_start)",
  // #271 (PR 271-0): red on main until 271a merges, by design.
  "signup_codes_email_idx: signup_codes(email)",
  "staff_events_staff_id_idx: staff_events(staff_id, clinic_id)",
];

const FK_ACTION: Record<string, string> = {
  a: "no action",
  r: "restrict",
  c: "cascade",
  n: "set null",
  d: "set default",
};

/** What the migrations built in `public`, in the same shapes as the expectation above. */
async function readSchema(db: TestDb) {
  const tables = (
    await db.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
    )
  ).map((r) => r.relname as string);

  const columnRows = await db.query(
    `SELECT c.relname AS "table", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS "notNull", pg_get_expr(d.adbin, d.adrelid) AS "defaultExpr",
            a.attidentity AS identity, a.attgenerated AS generated
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum`,
  );
  const columns: Record<string, Record<string, Col & { generated?: string }>> = {};
  for (const r of columnRows) {
    const col: Col & { generated?: string } = { type: r.type, notNull: r.notNull };
    if (r.defaultExpr !== null) {
      // The value the default produces, not how it was spelled: `0`, `0.0`
      // and `'0'::double precision` are all 0. Read in a fresh connection to
      // the test's own database.
      col.default = (await db.query(`SELECT (${r.defaultExpr}) AS v`))[0].v;
    }
    if (r.identity) col.identity = true;
    if (r.generated) col.generated = r.generated;
    (columns[r.table] ??= {})[r.name] = col;
  }

  const constraints = await db.query(
    `SELECT con.contype, c.relname AS "table", fc.relname AS "refTable",
            con.confdeltype, con.confupdtype,
            ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, i)
                  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.i) AS cols,
            ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, i)
                  JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.i) AS "refCols"
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_class fc ON fc.oid = con.confrelid
     WHERE n.nspname = 'public' AND con.contype IN ('p', 'f', 'u')`,
  );
  const primaryKeys: Record<string, string[]> = {};
  const foreignKeys: string[] = [];
  const unique: string[] = [];
  for (const r of constraints) {
    const cols = (r.cols as string[]).join(", ");
    if (r.contype === "p") primaryKeys[r.table] = r.cols;
    else if (r.contype === "u") unique.push(`${r.table}(${cols})`);
    else {
      foreignKeys.push(
        `${r.table}(${cols}) → ${r.refTable}(${(r.refCols as string[]).join(", ")})` +
          ` on delete ${FK_ACTION[r.confdeltype]} on update ${FK_ACTION[r.confupdtype]}`,
      );
    }
  }

  // Indexes that back no constraint. A unique one counts as uniqueness.
  const indexRows = await db.query(
    `SELECT ic.relname AS name, c.relname AS "table", i.indisunique AS "unique",
            i.indexprs IS NOT NULL AS "hasExpr", i.indpred IS NOT NULL AS partial, am.amname AS method,
            ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(n, j)
                  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n ORDER BY k.j) AS cols
     FROM pg_index i
     JOIN pg_class ic ON ic.oid = i.indexrelid
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_am am ON am.oid = ic.relam
     WHERE n.nspname = 'public'
       AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid)`,
  );
  const indexes: string[] = [];
  for (const r of indexRows) {
    const on = `${r.table}(${(r.cols as string[]).join(", ")})`;
    if (r.unique) unique.push(on);
    else {
      const extra = [r.method !== "btree" && r.method, r.hasExpr && "expression", r.partial && "partial"].filter(Boolean);
      indexes.push(`${r.name}: ${on}${extra.length ? ` [${extra.join(", ")}]` : ""}`);
    }
  }

  return {
    tables,
    columns,
    primaryKeys,
    foreignKeys: foreignKeys.sort(),
    unique: unique.sort(),
    indexes: indexes.sort(),
  };
}

/**
 * Everything a second run could change, read raw from the catalog: object
 * OIDs (a table dropped and recreated gets a new one), every column including
 * dropped ones, constraint and index definitions, triggers, sequences, and
 * every row of schema_migrations.
 */
async function snapshot(db: TestDb) {
  return {
    relations: await db.query(
      `SELECT c.oid::int AS oid, c.relname, c.relkind FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' ORDER BY c.relname`,
    ),
    columns: await db.query(
      `SELECT c.relname, a.attnum, a.attname, a.attisdropped, format_type(a.atttypid, a.atttypmod) AS type,
              a.attnotnull, a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid) AS def
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0
       ORDER BY c.relname, a.attnum`,
    ),
    constraints: await db.query(
      `SELECT con.oid::int AS oid, c.relname, con.conname, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' ORDER BY c.relname, con.conname`,
    ),
    indexes: await db.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY indexname`,
    ),
    triggers: await db.query(
      `SELECT c.relname, t.tgname FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND NOT t.tgisinternal ORDER BY c.relname, t.tgname`,
    ),
    sequences: await db.query(
      `SELECT sequencename, data_type::text, start_value::text, increment_by::text
       FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename`,
    ),
    migrations: await db.query(`SELECT * FROM schema_migrations ORDER BY 1`),
  };
}

/** The first request that reaches the database runs startup, which migrates (#47: the harness's `migrate`). */
async function migrateByRequest(base: string) {
  await migrate(base);
}

describe("migrations on Postgres (#30, 8b-2)", () => {
  it(
    "T1: on an empty database they build exactly the schema after 9a: 0001 (with inventory.seq), then clinics and clinic_id",
    () =>
      withServerOnFreshDb(async ({ db, server }) => {
        await migrateByRequest(server.base);
        const schema = await readSchema(db);

        expect(schema.tables, "tables in public").toEqual([...Object.keys(TABLES), "schema_migrations"].sort());

        for (const [table, expected] of Object.entries(TABLES)) {
          const actual = { ...schema.columns[table] };
          if (table === "inventory") {
            const { seq, ...rest } = actual;
            expect(seq, "inventory.seq: an identity column, NOT NULL, no other default").toMatchObject({
              type: expect.stringMatching(/^(integer|bigint)$/),
              notNull: true,
              identity: true,
            });
            expect(seq).not.toHaveProperty("default");
            expect(seq).not.toHaveProperty("generated");
            expect(rest, "inventory columns besides seq").toEqual(expected);
            expect(Object.keys(rest), "inventory column order besides seq").toEqual(Object.keys(expected));
          } else {
            // #26: pg returns a numeric as a string ("0.00"), so
            // invoices.total's default is compared by Number().
            if (table === "invoices" && actual.total?.default !== undefined) {
              actual.total = { ...actual.total, default: Number(actual.total.default) };
            }
            expect(actual, `${table} columns`).toEqual(expected);
            expect(Object.keys(actual), `${table} column order`).toEqual(Object.keys(expected));
          }
        }

        // clinic_id is the last column of every scoped table, inventory
        // included: after seq, which the check above sets aside. sessions
        // ends in clinic_id, then staff_id (#48).
        for (const table of CLINIC_SCOPED) {
          if (table === "sessions") {
            expect(Object.keys(schema.columns[table]).slice(-2), `${table}: last two columns`).toEqual([
              "clinic_id",
              "staff_id",
            ]);
          } else {
            expect(Object.keys(schema.columns[table]).at(-1), `${table}: last column`).toBe("clinic_id");
          }
        }

        const appKeys = Object.fromEntries(
          Object.entries(schema.primaryKeys).filter(([table]) => table !== "schema_migrations"),
        );
        expect(appKeys, "primary keys").toEqual(PRIMARY_KEYS);
        expect(schema.foreignKeys, "foreign keys").toEqual(FOREIGN_KEYS);
        expect(
          schema.unique.filter((u) => !u.startsWith("schema_migrations(")),
          "unique constraints and unique indexes",
        ).toEqual(UNIQUE);
        expect(schema.indexes, "indexes").toEqual(INDEXES);

        // The runner's own table: its columns are the implementation's
        // choice, but it holds exactly thirty-six migrations, 0001_init.sql,
        // 0002_clinics.sql, 0003_rls.sql (#10), 0004_staff.sql (#43),
        // 0005_login_codes.sql (#45), 0006_auth_sessions.sql (#46),
        // 0007_session_staff.sql (#48), 0008_manage_staff.sql (#49),
        // 0009_invoice_amounts.sql (#26), 0010_reactivate_staff.sql (#69),
        // 0011_staff_events.sql (#70), 0012_seat_limit.sql (#109),
        // 0013_seat_enforce.sql (#110), 0014_audit_events.sql (#111),
        // 0015_audit_changes.sql (#112), 0016_audit_reads.sql (#113) and
        // 0017_plans.sql (#128), 0018_subscriptions.sql (#129) and
        // 0019_seat_limit_follows_subscription.sql (#130) and
        // 0020_audit_export.sql (#132) and 0021_trial.sql (#134) and
        // 0022_subscription_invoices.sql (#136) and 0023_checkout.sql (#138)
        // and 0024_renewals.sql (#139) and 0025_renewal_retries.sql (#140,
        // PR 140a-0) and 0026_renewal_payment.sql (#140, PR 140b-0) and
        // 0027_plan_changes.sql #141 (PR 141a-0) and 0028_plan_change_payment.sql
        // #141 (PR 141b-0) and 0029_cancellations.sql #142 (PR 142a-0) and
        // 0030_charge_attempt_method.sql #199 (PR 199-0) and
        // 0031_bank_transfers.sql #143 (PR 143a-0) and
        // 0032_enterprise_no_card.sql #143 (PR 143b-0) and
        // 0033_report_allowance.sql #144 (PR 144a-0) and
        // 0034_clinic_profile.sql #267 (PR 267-0) and
        // 0035_clinic_logo.sql #268 (PR 268-0) and
        // 0036_clinic_signup.sql #271 (PR 271-0), one row each.
        const ledger = await db.query("SELECT * FROM schema_migrations");
        const names = ledger.map((row) =>
          Object.values(row).filter((v) => typeof v === "string" && v.endsWith(".sql")),
        );
        for (const n of names) expect(n, "each schema_migrations row names one migration").toHaveLength(1);
        expect(names.flat().sort(), "schema_migrations rows").toEqual(LEDGER);
      }),
    SERVER_START_MS + 60_000,
  );

  it(
    "T2: restarting the server on the same database changes nothing in the schema or schema_migrations",
    () =>
      withCleanup(async (defer) => {
        const db = await createTestDb();
        defer(db.drop);
        const dataDir = makeDataDir();
        defer(() => rmSync(dataDir, { recursive: true, force: true }));
        const env = { DATABASE_URL: db.url };

        const first = await startServer({ dataDir, env });
        defer(first.stop);
        await migrateByRequest(first.base);
        await first.stop();

        // Without this a run that migrated nothing would compare two empty
        // snapshots and pass.
        const tables = await db.query(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'schema_migrations'`,
        );
        expect(tables, "the first run created schema_migrations").toHaveLength(1);
        const before = await snapshot(db);
        expect(before.migrations.length, "the first run recorded a migration").toBeGreaterThan(0);
        expect(before.relations.length, "the first run created tables").toBeGreaterThan(1);

        const second = await startServer({ dataDir, env });
        defer(second.stop);
        await migrateByRequest(second.base);
        const after = await snapshot(db);

        expect(after).toEqual(before);
      }),
    2 * SERVER_START_MS + 60_000,
  );
});
