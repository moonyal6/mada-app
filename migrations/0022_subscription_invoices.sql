-- Subscription invoices (#136, 136a).
--
-- Three new tables: subscription_invoices, subscription_invoice_lines and
-- subscription_invoice_attempts. Five trigger functions, eleven triggers and
-- one grant. No existing table, column, grant, policy, function or trigger
-- changes. The clinical-session table from 0001 is not touched and not named
-- by any statement here; this is Mada's own record of what it asks a clinic to
-- pay. Nothing reads or writes these tables yet (#137 shows them, #138 and
-- later write them).
--
-- Numbers. One gapless counter is shared by every clinic, because Mada is the
-- one seller. A BEFORE INSERT trigger takes pg_advisory_xact_lock(3, 0), then
-- sets number = max(number) + 1 and issued_at = clock_timestamp(). The lock is
-- held to the end of the transaction (classes 1 and 2 are login's; the
-- single-key startup lock is a separate key space). A concurrent issuer waits
-- and then sees the committed row. A rolled-back issue frees its number, which
-- was never issued, so nothing is reused and there are no gaps. Rows are never
-- deleted and the number never changes, so an issued number is never reused. A
-- sequence or IDENTITY would leave gaps after a rollback. A writer that
-- supplies number or issued_at, or inserts a status other than open, is
-- refused (55000). Issuing must run under READ COMMITTED: under REPEATABLE
-- READ a stale snapshot makes max() miss a committed row and the insert fails
-- with 23505 on subscription_invoices_pkey (it fails safe).
--
-- Issuing means inserting the invoice and all its lines in one READ COMMITTED
-- transaction. A check deferred to COMMIT (constraint triggers on both
-- tables) requires at least one line and that the sum of line amounts equals
-- subtotal_halalas; otherwise it fails with 23514 at COMMIT, naming constraint
-- subscription_invoices_lines_sum. A COMMIT error means nothing was issued.
-- Every line amount is above 0 and the subtotal is frozen, so a line added
-- later breaks the sum: lines can only be written in the issuing transaction.
-- A writer that catches an error inside its transaction gets a COMMIT that
-- resolves as ROLLBACK. The sum check fails closed: an invoice it can't see is
-- an error, not a pass.
--
-- An invoice is frozen once issued. Only status, paid_at, voided_at and
-- void_reason can change, and only along open to paid, open to void, paid to
-- void. void is terminal. paid_at is set only on open to paid and never
-- changes; voiding a paid invoice keeps it and refunds nothing (refunds belong
-- to later issues). A void needs voided_at and a reason that isn't blank. A
-- mistake is corrected by voiding and issuing a new invoice; there is no
-- reissue link (ZATCA's credit-note reference is a column Phase 6 adds). A
-- no-op UPDATE passes, even on a paid invoice, so a writer updates
-- WHERE status = 'open' and checks the row count: 0 rows means the invoice is
-- already paid or void.
--
-- Paying. open to paid is refused (55000) unless the invoice has an attempt
-- with status succeeded and amount_halalas equal to total_halalas. The order
-- is: record the attempt first, then mark the invoice paid. paid to paid is
-- not a transition, so an invoice can't be marked paid twice. An attempt can
-- be recorded on an invoice in any status; a late payment on a void invoice is
-- still a fact. Attempts: method card or bank_transfer; reference is the
-- provider's payment id or the bank reference and may be NULL while pending
-- (the unknown charge result of #135 has no payment id); succeeded needs a
-- reference; UNIQUE (method, reference), so one payment can't be recorded
-- twice. The status goes pending to succeeded or failed once and is frozen
-- after that. While pending, reference may be set from NULL once.
--
-- Lines. kind is seats or proration. A seats line has amount = quantity times
-- unit price exactly. A proration line has 0 < amount <= quantity times unit
-- price; its formula and rounding belong to #141. For #141: a proration that
-- rounds to 0 is refused (every line amount is above 0), so that writer skips
-- issuing. Lines can't be updated or deleted.
--
-- Amounts are integer halalas. The VAT rate is integer basis points (1500 is
-- 15.00%). subscription_invoices_vat_rate_check holds the rate at 0 until the
-- company registers for VAT; registering for VAT is a migration replacing that
-- CHECK. The VAT rule is a CHECK: vat = (subtotal times rate + 5000) / 10000,
-- integer division, which rounds half up at invoice level; then total =
-- subtotal + vat. Both are computed in bigint. There is no currency column:
-- SAR is implied, as in #135. Postgres reports the first failing CHECK in
-- constraint-name order.
--
-- No app write path. mada_app gets SELECT on subscription_invoices and
-- subscription_invoice_lines and nothing on attempts. A later app writer is a
-- SECURITY DEFINER function granted to mada_app and owned by the owner role;
-- on PG 18 a deferred AFTER trigger runs as the role that was active when the
-- event was queued, so the deferred sum check then runs as that owner and sees
-- every row. All five functions here are SECURITY INVOKER, plpgsql, VOLATILE,
-- with a fixed search_path and EXECUTE revoked from PUBLIC. Every rule is a
-- constraint or trigger, so it binds the owner too; DISABLE TRIGGER as owner is
-- out of scope, as for 0017 and 0018. subscription_invoices_no_truncate is
-- reached only through TRUNCATE ... CASCADE, because a plain TRUNCATE of the
-- invoice table fails 0A000 first (other tables reference it).
--
-- Row-level security: all three tables have ENABLE and FORCE and one
-- clinic_isolation policy FOR ALL. As in 9a, UNIQUE (number, clinic_id) on the
-- invoice table, and lines and attempts reference (invoice_number, clinic_id),
-- so a child row can't belong to another clinic.
--
-- A data-only pg_restore with triggers enabled fails (numbering refuses a
-- supplied number); a data-only restore needs --disable-triggers.
--
-- Traps in tests/plans-no-price.test.ts (it scans this file, comments
-- included): never write a price-named or halala-named identifier followed by
-- an equals sign or a colon and a digit; use > 0 and expressions. Never write
-- a write verb followed by the plans table.
-- Other traps: outside comments, never write the clinical table's name as a
-- standalone word, message strings included (SI1 strips comments and refuses
-- it); no function-level SET of a custom mada.* setting (a non-superuser owner
-- gets 42501), only search_path; the attempts id is IDENTITY, not serial;
-- schema-qualify table names in function bodies (public.subscription_...).
--
-- This migration runs as the role that owns the tables (DATABASE_OWNER_URL).
-- Numbering's max(number) runs as the issuing role and must see every clinic's
-- rows. Under FORCE row-level security a role that is neither a superuser nor
-- BYPASSRLS would see one clinic's rows and issue duplicate numbers. The guard
-- below refuses that role, as 0008's and 0018's do.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0022 numbers each subscription invoice with max(number) across every clinic, which under row-level security would see one clinic only and issue duplicate numbers. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE TABLE subscription_invoices(
  number integer NOT NULL,
  clinic_id text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  subtotal_halalas integer NOT NULL,
  vat_rate_basis_points integer NOT NULL,
  vat_halalas integer NOT NULL,
  total_halalas integer NOT NULL,
  status text NOT NULL,
  issued_at timestamptz NOT NULL,
  paid_at timestamptz,
  voided_at timestamptz,
  void_reason text,
  CONSTRAINT subscription_invoices_pkey PRIMARY KEY (number),
  CONSTRAINT subscription_invoices_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_invoices_number_clinic_id_key UNIQUE (number, clinic_id),
  CONSTRAINT subscription_invoices_number_check CHECK (number > 0),
  CONSTRAINT subscription_invoices_status_check CHECK (status IN ('open','paid','void')),
  CONSTRAINT subscription_invoices_period_check CHECK (period_end > period_start),
  CONSTRAINT subscription_invoices_subtotal_check CHECK (subtotal_halalas > 0),
  CONSTRAINT subscription_invoices_vat_rate_check CHECK (vat_rate_basis_points = 0),
  CONSTRAINT subscription_invoices_vat_check CHECK (vat_halalas::bigint = (subtotal_halalas::bigint * vat_rate_basis_points + 5000) / 10000),
  CONSTRAINT subscription_invoices_total_check CHECK (total_halalas::bigint = subtotal_halalas::bigint + vat_halalas),
  CONSTRAINT subscription_invoices_state_check CHECK (
    (status = 'open' AND paid_at IS NULL AND voided_at IS NULL AND void_reason IS NULL)
    OR (status = 'paid' AND paid_at IS NOT NULL AND voided_at IS NULL AND void_reason IS NULL)
    OR (status = 'void' AND voided_at IS NOT NULL AND void_reason IS NOT NULL)),
  CONSTRAINT subscription_invoices_void_reason_check CHECK (void_reason IS NULL OR btrim(void_reason) <> '')
);
ALTER TABLE subscription_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_invoices FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TABLE subscription_invoice_lines(
  invoice_number integer NOT NULL,
  clinic_id text NOT NULL,
  line_no integer NOT NULL,
  kind text NOT NULL,
  description text NOT NULL,
  quantity integer NOT NULL,
  unit_price_halalas integer NOT NULL,
  amount_halalas integer NOT NULL,
  CONSTRAINT subscription_invoice_lines_pkey PRIMARY KEY (invoice_number, line_no),
  CONSTRAINT subscription_invoice_lines_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_invoice_lines_invoice_fkey FOREIGN KEY (invoice_number, clinic_id) REFERENCES subscription_invoices(number, clinic_id),
  CONSTRAINT subscription_invoice_lines_line_no_check CHECK (line_no > 0),
  CONSTRAINT subscription_invoice_lines_kind_check CHECK (kind IN ('seats','proration')),
  CONSTRAINT subscription_invoice_lines_description_check CHECK (btrim(description) <> ''),
  CONSTRAINT subscription_invoice_lines_quantity_check CHECK (quantity > 0),
  CONSTRAINT subscription_invoice_lines_unit_price_check CHECK (unit_price_halalas > 0),
  CONSTRAINT subscription_invoice_lines_amount_check CHECK (
    amount_halalas > 0
    AND (kind <> 'seats' OR amount_halalas::bigint = quantity::bigint * unit_price_halalas)
    AND (kind <> 'proration' OR amount_halalas::bigint <= quantity::bigint * unit_price_halalas))
);
ALTER TABLE subscription_invoice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_invoice_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_invoice_lines FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TABLE subscription_invoice_attempts(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT subscription_invoice_attempts_pkey PRIMARY KEY,
  invoice_number integer NOT NULL,
  clinic_id text NOT NULL,
  method text NOT NULL,
  reference text,
  amount_halalas integer NOT NULL,
  status text NOT NULL,
  failure_code text,
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  CONSTRAINT subscription_invoice_attempts_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_invoice_attempts_invoice_fkey FOREIGN KEY (invoice_number, clinic_id) REFERENCES subscription_invoices(number, clinic_id),
  CONSTRAINT subscription_invoice_attempts_method_reference_key UNIQUE (method, reference),
  CONSTRAINT subscription_invoice_attempts_method_check CHECK (method IN ('card','bank_transfer')),
  CONSTRAINT subscription_invoice_attempts_reference_check CHECK (reference IS NULL OR btrim(reference) <> ''),
  CONSTRAINT subscription_invoice_attempts_amount_check CHECK (amount_halalas > 0),
  CONSTRAINT subscription_invoice_attempts_status_check CHECK (status IN ('pending','succeeded','failed')),
  CONSTRAINT subscription_invoice_attempts_state_check CHECK (
    ((status = 'pending') = (finished_at IS NULL))
    AND (status <> 'succeeded' OR reference IS NOT NULL)
    AND (failure_code IS NULL OR status = 'failed')),
  CONSTRAINT subscription_invoice_attempts_failure_code_check CHECK (failure_code IS NULL OR btrim(failure_code) <> ''),
  CONSTRAINT subscription_invoice_attempts_finished_check CHECK (finished_at IS NULL OR finished_at >= started_at)
);
ALTER TABLE subscription_invoice_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_invoice_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_invoice_attempts FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

GRANT SELECT ON subscription_invoices, subscription_invoice_lines TO mada_app;

CREATE FUNCTION public.subscription_invoice_number()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.number IS NOT NULL OR NEW.issued_at IS NOT NULL THEN
    RAISE EXCEPTION 'number and issued_at are assigned by the database' USING ERRCODE = '55000';
  END IF;
  IF NEW.status IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'a subscription invoice is issued open' USING ERRCODE = '55000';
  END IF;
  PERFORM pg_advisory_xact_lock(3, 0);
  NEW.number := coalesce((SELECT max(i.number) FROM public.subscription_invoices i), 0) + 1;
  NEW.issued_at := clock_timestamp();
  RETURN NEW;
END
$$;

CREATE FUNCTION public.subscription_invoice_guard()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.number IS DISTINCT FROM OLD.number
     OR NEW.clinic_id IS DISTINCT FROM OLD.clinic_id
     OR NEW.period_start IS DISTINCT FROM OLD.period_start
     OR NEW.period_end IS DISTINCT FROM OLD.period_end
     OR NEW.subtotal_halalas IS DISTINCT FROM OLD.subtotal_halalas
     OR NEW.vat_rate_basis_points IS DISTINCT FROM OLD.vat_rate_basis_points
     OR NEW.vat_halalas IS DISTINCT FROM OLD.vat_halalas
     OR NEW.total_halalas IS DISTINCT FROM OLD.total_halalas
     OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
    RAISE EXCEPTION 'an issued subscription invoice cannot be changed' USING ERRCODE = '55000';
  END IF;

  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;

  IF NOT ((OLD.status = 'open' AND NEW.status IN ('paid','void'))
          OR (OLD.status = 'paid' AND NEW.status = 'void')) THEN
    RAISE EXCEPTION 'a subscription invoice cannot go from % to %', OLD.status, NEW.status
      USING ERRCODE = '55000';
  END IF;

  IF NEW.paid_at IS DISTINCT FROM OLD.paid_at
     AND NOT (OLD.status = 'open' AND NEW.status = 'paid') THEN
    RAISE EXCEPTION 'paid_at is set only when the invoice is paid' USING ERRCODE = '55000';
  END IF;

  IF NEW.status = 'paid' AND NOT EXISTS (
    SELECT 1 FROM public.subscription_invoice_attempts a
    WHERE a.invoice_number = NEW.number
      AND a.clinic_id = NEW.clinic_id
      AND a.status = 'succeeded'
      AND a.amount_halalas = NEW.total_halalas
  ) THEN
    RAISE EXCEPTION 'a subscription invoice is paid only after a succeeded attempt for its total'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END
$$;

CREATE FUNCTION public.subscription_invoice_lines_sum()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_number integer;
  v_subtotal integer;
  v_count bigint;
  v_sum bigint;
BEGIN
  IF TG_TABLE_NAME = 'subscription_invoices' THEN
    v_number := NEW.number;
  ELSIF TG_TABLE_NAME = 'subscription_invoice_lines' THEN
    v_number := NEW.invoice_number;
  END IF;

  IF v_number IS NULL THEN
    RAISE EXCEPTION 'subscription invoice lines check: no invoice number'
      USING ERRCODE = '23514', CONSTRAINT = 'subscription_invoices_lines_sum';
  END IF;

  SELECT i.subtotal_halalas INTO v_subtotal
  FROM public.subscription_invoices i
  WHERE i.number = v_number;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription invoice % is not visible to the lines check', v_number
      USING ERRCODE = '23514', CONSTRAINT = 'subscription_invoices_lines_sum';
  END IF;

  SELECT count(*), coalesce(sum(l.amount_halalas::bigint), 0) INTO v_count, v_sum
  FROM public.subscription_invoice_lines l
  WHERE l.invoice_number = v_number;

  IF v_count = 0 THEN
    RAISE EXCEPTION 'subscription invoice % has no line', v_number
      USING ERRCODE = '23514', CONSTRAINT = 'subscription_invoices_lines_sum';
  END IF;
  IF v_sum <> v_subtotal THEN
    RAISE EXCEPTION 'subscription invoice % lines add up to % but the subtotal is %', v_number, v_sum, v_subtotal
      USING ERRCODE = '23514', CONSTRAINT = 'subscription_invoices_lines_sum';
  END IF;

  RETURN NULL;
END
$$;

CREATE FUNCTION public.subscription_invoice_attempt_guard()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;

  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'a finished payment attempt cannot be changed' USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
     OR NEW.clinic_id IS DISTINCT FROM OLD.clinic_id
     OR NEW.method IS DISTINCT FROM OLD.method
     OR NEW.amount_halalas IS DISTINCT FROM OLD.amount_halalas
     OR NEW.started_at IS DISTINCT FROM OLD.started_at THEN
    RAISE EXCEPTION 'a pending payment attempt changes only its status, reference and failure code' USING ERRCODE = '55000';
  END IF;

  IF NEW.reference IS DISTINCT FROM OLD.reference AND OLD.reference IS NOT NULL THEN
    RAISE EXCEPTION 'the reference of a payment attempt is set once' USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END
$$;

CREATE FUNCTION public.subscription_invoice_refuse()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% on % is refused', TG_OP, TG_TABLE_NAME USING ERRCODE = '55000';
END
$$;

REVOKE EXECUTE ON FUNCTION public.subscription_invoice_number() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.subscription_invoice_guard() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.subscription_invoice_lines_sum() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.subscription_invoice_attempt_guard() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.subscription_invoice_refuse() FROM PUBLIC;

CREATE TRIGGER subscription_invoices_number
  BEFORE INSERT ON subscription_invoices
  FOR EACH ROW EXECUTE FUNCTION public.subscription_invoice_number();
CREATE TRIGGER subscription_invoices_guard
  BEFORE UPDATE ON subscription_invoices
  FOR EACH ROW EXECUTE FUNCTION public.subscription_invoice_guard();
CREATE TRIGGER subscription_invoices_no_delete
  BEFORE DELETE ON subscription_invoices
  FOR EACH ROW EXECUTE FUNCTION public.subscription_invoice_refuse();
CREATE TRIGGER subscription_invoices_no_truncate
  BEFORE TRUNCATE ON subscription_invoices
  FOR EACH STATEMENT EXECUTE FUNCTION public.subscription_invoice_refuse();
CREATE CONSTRAINT TRIGGER subscription_invoices_lines_sum
  AFTER INSERT ON subscription_invoices
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.subscription_invoice_lines_sum();

CREATE CONSTRAINT TRIGGER subscription_invoice_lines_sum
  AFTER INSERT ON subscription_invoice_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.subscription_invoice_lines_sum();
CREATE TRIGGER subscription_invoice_lines_no_change
  BEFORE UPDATE OR DELETE ON subscription_invoice_lines
  FOR EACH ROW EXECUTE FUNCTION public.subscription_invoice_refuse();
CREATE TRIGGER subscription_invoice_lines_no_truncate
  BEFORE TRUNCATE ON subscription_invoice_lines
  FOR EACH STATEMENT EXECUTE FUNCTION public.subscription_invoice_refuse();

CREATE TRIGGER subscription_invoice_attempts_guard
  BEFORE UPDATE ON subscription_invoice_attempts
  FOR EACH ROW EXECUTE FUNCTION public.subscription_invoice_attempt_guard();
CREATE TRIGGER subscription_invoice_attempts_no_delete
  BEFORE DELETE ON subscription_invoice_attempts
  FOR EACH ROW EXECUTE FUNCTION public.subscription_invoice_refuse();
CREATE TRIGGER subscription_invoice_attempts_no_truncate
  BEFORE TRUNCATE ON subscription_invoice_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION public.subscription_invoice_refuse();
