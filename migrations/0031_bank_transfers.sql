-- Bank-transfer billing documents and payments (#143, 143a).
--
-- The database half of paying by bank transfer, for enterprise clinics. The
-- founder issues an enterprise invoice for the agreed seats and price per seat
-- (bank_invoice_issue), and later records the transfer that paid it
-- (bank_transfer_record). Recording has the same effect as a card payment: the
-- invoice is paid by a succeeded attempt for its total, the subscription
-- becomes active with the invoice's period, and the history row has cause
-- payment. Nothing calls these functions yet except the owner role, through
-- the founder script (143c). The card paths are closed to enterprise clinics
-- by 0032 (143b).
--
-- Tables. subscription_bank_invoices has one row per enterprise invoice and is
-- what marks an invoice as a bank-transfer one: its kind (start or renewal),
-- the plan version, the seats and who issued it. The price per seat is the
-- unit price on line 1 of the invoice. subscription_bank_transfers has one row
-- per paid bank invoice: the attempt, the date the money arrived and who
-- recorded it, UNIQUE on the invoice number. Both are immutable, with ENABLE
-- and FORCE row-level security, one clinic_isolation policy FOR ALL with USING
-- and WITH CHECK (the text of 0022's), no identity column and no grant to
-- mada_app. The two payments_refuse triggers (0024) raise 55000 on UPDATE,
-- DELETE and TRUNCATE. The money itself is a normal row in
-- subscription_invoice_attempts: method bank_transfer, status succeeded, and
-- the bank reference. 0022 already allows it, and its UNIQUE on method and
-- reference stops one transfer from being recorded twice.
--
-- A bank transfer is never pending. The attempt is inserted as succeeded, in
-- the same call that marks the invoice paid.
--
-- History. subscription_events gains actor text NULL, with a CHECK that it is
-- not blank. subscription_record (0018, its only definition) is replaced with
-- exactly three edits: the column in the INSERT list, a comma after the
-- timestamp, and the new last value, the transaction's mada.subscription_by.
-- Every other writer leaves actor NULL.
--
-- Contract. bank_invoice_issue(clinic, seats, unit price, by) answers
-- unknown_clinic, not_allowed (with the status), no_plan, seats_out_of_range
-- (with min and max), payment_in_progress (a pending attempt on an open
-- invoice of the clinic, started in the last 15 minutes) or issued. It voids
-- every open invoice of the clinic before it inserts the new one, so the new
-- invoice is the only open one. It does not change the subscription.
-- bank_transfer_record(clinic, invoice, amount, reference, received on, by)
-- answers unknown_clinic, unknown_invoice, already_paid, void,
-- amount_mismatch (with the total), reference_used, received_in_future,
-- expired, not_applicable (with the status), plan_retired or recorded. Every
-- answer but recorded writes nothing. A NULL or blank argument raises 22023
-- before anything is read. Both are SECURITY INVOKER: only the owner role,
-- which has BYPASSRLS, executes them, and EXECUTE is revoked from PUBLIC with
-- no grant.
--
-- Lock order, the same as 0023 and 0024: the subscription row (FOR NO KEY
-- UPDATE), then the bank invoice row (FOR SHARE), the plan row (FOR SHARE),
-- the attempts of the invoice (FOR UPDATE) and the invoice (FOR UPDATE).
--
-- Cause and actor. Recording sets mada.subscription_cause to payment,
-- mada.subscription_by and mada.seat_limit_by to the recorder around the one
-- statement that moves the subscription: save the three current values,
-- set_config with a transaction-local flag, restore them. It is never a
-- function-level setting of a custom mada.* name, which a non-superuser owner
-- can't create. 0019's trigger then moves the seat limit with source payment.
--
-- Traps in tests that scan this file or the function bodies. Comments are
-- allowed in the file but none are allowed inside a function body. No
-- exception handler in any body: a failure is a RAISE with an error code, or an
-- early return. Every table in a body is written public.name. The plans scan
-- (PL8) reads this file too, comments included, so no write verb is followed by
-- the plans table and no price-named or halala-named identifier is followed by
-- an equals sign or a colon and a digit. No standalone plural word for the
-- clinical table anywhere. The seat limit name appears in a body only as
-- mada.seat_limit_by. No body writes the clinics table or the seat limit
-- events.
--
-- The DO guard below is 0024's: the functions read subscriptions, attempts and
-- invoice rows under FORCE row-level security with no clinic context, so the owner
-- must be a superuser or BYPASSRLS.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0031 defines functions that read and write subscriptions, invoice rows and payment attempts, which are under row-level security, with no clinic context. Owned by a role that is neither a superuser nor BYPASSRLS they would see no rows. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

ALTER TABLE subscription_events ADD COLUMN actor text;
ALTER TABLE subscription_events
  ADD CONSTRAINT subscription_events_actor_check CHECK (actor IS NULL OR btrim(actor) <> '');

CREATE OR REPLACE FUNCTION public.subscription_record()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.subscription_events(clinic_id, cause, old_values, new_values, db_role, at, actor)
  VALUES (
    NEW.clinic_id,
    nullif(current_setting('mada.subscription_cause', true), ''),
    CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END,
    to_jsonb(NEW),
    session_user::text,
    clock_timestamp(),
    nullif(current_setting('mada.subscription_by', true), '')
  );
  RETURN NULL;
END
$$;

CREATE TABLE subscription_bank_invoices(
  invoice_number integer NOT NULL,
  clinic_id text NOT NULL,
  kind text NOT NULL,
  plan_code text NOT NULL,
  plan_version integer NOT NULL,
  seats integer NOT NULL,
  issued_by text NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT subscription_bank_invoices_pkey PRIMARY KEY (invoice_number),
  CONSTRAINT subscription_bank_invoices_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_bank_invoices_invoice_fkey FOREIGN KEY (invoice_number, clinic_id) REFERENCES subscription_invoices(number, clinic_id),
  CONSTRAINT subscription_bank_invoices_plan_fkey FOREIGN KEY (plan_code, plan_version) REFERENCES plans(code, version),
  CONSTRAINT subscription_bank_invoices_kind_check CHECK (kind IN ('start', 'renewal')),
  CONSTRAINT subscription_bank_invoices_plan_code_check CHECK (plan_code = 'enterprise'),
  CONSTRAINT subscription_bank_invoices_seats_check CHECK (seats > 0),
  CONSTRAINT subscription_bank_invoices_issued_by_check CHECK (btrim(issued_by) <> '')
);
ALTER TABLE subscription_bank_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_bank_invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_bank_invoices FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TABLE subscription_bank_transfers(
  attempt_id bigint NOT NULL,
  invoice_number integer NOT NULL,
  clinic_id text NOT NULL,
  received_on date NOT NULL,
  recorded_by text NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT subscription_bank_transfers_pkey PRIMARY KEY (attempt_id),
  CONSTRAINT subscription_bank_transfers_invoice_number_key UNIQUE (invoice_number),
  CONSTRAINT subscription_bank_transfers_attempt_fkey FOREIGN KEY (attempt_id) REFERENCES subscription_invoice_attempts(id),
  CONSTRAINT subscription_bank_transfers_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_bank_transfers_bank_invoice_fkey FOREIGN KEY (invoice_number) REFERENCES subscription_bank_invoices(invoice_number),
  CONSTRAINT subscription_bank_transfers_invoice_fkey FOREIGN KEY (invoice_number, clinic_id) REFERENCES subscription_invoices(number, clinic_id),
  CONSTRAINT subscription_bank_transfers_recorded_by_check CHECK (btrim(recorded_by) <> '')
);
ALTER TABLE subscription_bank_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_bank_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_bank_transfers FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TRIGGER subscription_bank_invoices_no_change
  BEFORE UPDATE OR DELETE ON subscription_bank_invoices
  FOR EACH ROW EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER subscription_bank_invoices_no_truncate
  BEFORE TRUNCATE ON subscription_bank_invoices
  FOR EACH STATEMENT EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER subscription_bank_transfers_no_change
  BEFORE UPDATE OR DELETE ON subscription_bank_transfers
  FOR EACH ROW EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER subscription_bank_transfers_no_truncate
  BEFORE TRUNCATE ON subscription_bank_transfers
  FOR EACH STATEMENT EXECUTE FUNCTION public.payments_refuse();

CREATE FUNCTION public.bank_invoice_issue(p_clinic_id text, p_seats integer, p_unit_halalas integer, p_by text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
  v_plan public.plans;
  v_kind text;
  v_start timestamptz;
  v_end timestamptz;
  v_amount bigint;
  v_number integer;
  v_voided integer[];
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_seats IS NULL OR p_unit_halalas IS NULL
     OR p_by IS NULL OR btrim(p_by) = ''
     OR p_seats < 1 OR p_unit_halalas < 1 THEN
    RAISE EXCEPTION 'a bank invoice needs a clinic, seats, a price per seat and who issues it' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id
  FOR NO KEY UPDATE OF s;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'unknown_clinic');
  END IF;

  IF v_sub.status IN ('active', 'past_due')
     AND v_sub.plan_code IS NOT DISTINCT FROM 'enterprise'
     AND v_sub.current_period_end IS NOT NULL THEN
    v_kind := 'renewal';
    v_start := v_sub.current_period_end;
    SELECT p.* INTO v_plan
    FROM public.plans p
    WHERE p.code = v_sub.plan_code AND p.version = v_sub.plan_version
    FOR SHARE OF p;
  ELSIF v_sub.status IN ('trialing', 'comped', 'read_only') THEN
    v_kind := 'start';
    v_start := t;
    SELECT p.* INTO v_plan
    FROM public.plans p
    WHERE p.code = 'enterprise' AND p.active
    ORDER BY p.version DESC
    LIMIT 1
    FOR SHARE OF p;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('result', 'no_plan');
    END IF;
  ELSE
    RETURN jsonb_build_object('result', 'not_allowed', 'status', v_sub.status);
  END IF;
  v_end := public.billing_period_end(v_start);

  IF p_seats < v_plan.min_seats OR p_seats > v_plan.max_seats THEN
    RETURN jsonb_build_object('result', 'seats_out_of_range', 'min', v_plan.min_seats, 'max', v_plan.max_seats);
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.subscription_invoice_attempts a
    JOIN public.subscription_invoices i ON i.number = a.invoice_number AND i.clinic_id = a.clinic_id
    WHERE a.clinic_id = p_clinic_id
      AND a.status = 'pending'
      AND i.status = 'open'
      AND a.started_at > t - interval '15 minutes'
  ) THEN
    RETURN jsonb_build_object('result', 'payment_in_progress');
  END IF;

  v_amount := p_unit_halalas::bigint * p_seats;
  IF v_amount > 2147483647 THEN
    RAISE EXCEPTION 'the amount does not fit an integer' USING ERRCODE = '22003';
  END IF;

  WITH voided AS (
    UPDATE public.subscription_invoices i
    SET status = 'void', voided_at = clock_timestamp(), void_reason = 'superseded by an enterprise invoice'
    WHERE i.clinic_id = p_clinic_id AND i.status = 'open'
    RETURNING i.number
  )
  SELECT coalesce(array_agg(v.number ORDER BY v.number), ARRAY[]::integer[]) INTO v_voided
  FROM voided v;

  INSERT INTO public.subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas,
    vat_rate_basis_points, vat_halalas, total_halalas, status)
  VALUES (p_clinic_id, v_start, v_end, v_amount, 0, 0, v_amount, 'open')
  RETURNING number INTO v_number;

  INSERT INTO public.subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description,
    quantity, unit_price_halalas, amount_halalas)
  VALUES (v_number, p_clinic_id, 1, 'seats', 'اشتراك مدى الشهري: ' || v_plan.name_ar, p_seats, p_unit_halalas, v_amount);

  INSERT INTO public.subscription_bank_invoices(invoice_number, clinic_id, kind, plan_code, plan_version,
    seats, issued_by, created_at)
  VALUES (v_number, p_clinic_id, v_kind, v_plan.code, v_plan.version, p_seats, p_by, now());

  RETURN jsonb_build_object(
    'result', 'issued',
    'invoice_number', v_number,
    'kind', v_kind,
    'plan_version', v_plan.version,
    'seats', p_seats,
    'unit_halalas', p_unit_halalas,
    'total_halalas', v_amount,
    'period_start', v_start,
    'period_end', v_end,
    'voided', to_jsonb(v_voided)
  );
END
$$;

CREATE FUNCTION public.bank_transfer_record(
  p_clinic_id text, p_invoice_number integer, p_amount_halalas integer,
  p_reference text, p_received_on date, p_by text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
  v_bank public.subscription_bank_invoices;
  v_plan public.plans;
  v_invoice public.subscription_invoices;
  v_unit integer;
  v_attempt_id bigint;
  v_cause text;
  v_by text;
  v_limit_by text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_invoice_number IS NULL OR p_amount_halalas IS NULL
     OR p_reference IS NULL OR btrim(p_reference) = ''
     OR p_received_on IS NULL
     OR p_by IS NULL OR btrim(p_by) = ''
     OR p_amount_halalas < 1 THEN
    RAISE EXCEPTION 'a bank transfer needs a clinic, an invoice, an amount, a reference, a date and who records it' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id
  FOR NO KEY UPDATE OF s;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'unknown_clinic');
  END IF;

  SELECT b.* INTO v_bank
  FROM public.subscription_bank_invoices b
  WHERE b.invoice_number = p_invoice_number AND b.clinic_id = p_clinic_id
  FOR SHARE OF b;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'unknown_invoice');
  END IF;

  SELECT p.* INTO v_plan
  FROM public.plans p
  WHERE p.code = v_bank.plan_code AND p.version = v_bank.plan_version
  FOR SHARE OF p;

  PERFORM 1
  FROM public.subscription_invoice_attempts a
  WHERE a.invoice_number = p_invoice_number AND a.clinic_id = p_clinic_id
  FOR UPDATE OF a;

  SELECT i.* INTO v_invoice
  FROM public.subscription_invoices i
  WHERE i.number = p_invoice_number AND i.clinic_id = p_clinic_id
  FOR UPDATE OF i;

  IF v_invoice.status = 'paid' THEN
    RETURN jsonb_build_object('result', 'already_paid');
  END IF;
  IF v_invoice.status = 'void' THEN
    RETURN jsonb_build_object('result', 'void');
  END IF;
  IF p_amount_halalas <> v_invoice.total_halalas THEN
    RETURN jsonb_build_object('result', 'amount_mismatch', 'total_halalas', v_invoice.total_halalas);
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.subscription_invoice_attempts a
    WHERE a.method = 'bank_transfer' AND a.reference = p_reference
  ) THEN
    RETURN jsonb_build_object('result', 'reference_used');
  END IF;
  IF p_received_on > (t AT TIME ZONE 'Asia/Riyadh')::date THEN
    RETURN jsonb_build_object('result', 'received_in_future');
  END IF;
  IF v_invoice.period_end <= t THEN
    RETURN jsonb_build_object('result', 'expired');
  END IF;
  IF NOT (
    (v_bank.kind = 'start' AND v_sub.status IN ('trialing', 'comped', 'read_only'))
    OR (v_bank.kind = 'renewal'
        AND v_sub.status IN ('active', 'past_due', 'read_only')
        AND v_sub.plan_code IS NOT DISTINCT FROM 'enterprise'
        AND v_sub.current_period_end IS NOT DISTINCT FROM v_invoice.period_start)
  ) THEN
    RETURN jsonb_build_object('result', 'not_applicable', 'status', v_sub.status);
  END IF;
  IF (v_sub.plan_code IS DISTINCT FROM v_bank.plan_code OR v_sub.plan_version IS DISTINCT FROM v_bank.plan_version)
     AND v_plan.active IS NOT TRUE THEN
    RETURN jsonb_build_object('result', 'plan_retired');
  END IF;

  SELECT l.unit_price_halalas INTO v_unit
  FROM public.subscription_invoice_lines l
  WHERE l.invoice_number = p_invoice_number AND l.line_no = 1;

  INSERT INTO public.subscription_invoice_attempts(invoice_number, clinic_id, method, reference,
    amount_halalas, status, started_at, finished_at)
  VALUES (p_invoice_number, p_clinic_id, 'bank_transfer', p_reference, p_amount_halalas, 'succeeded', t, t)
  RETURNING id INTO v_attempt_id;

  INSERT INTO public.subscription_bank_transfers(attempt_id, invoice_number, clinic_id, received_on,
    recorded_by, created_at)
  VALUES (v_attempt_id, p_invoice_number, p_clinic_id, p_received_on, p_by, now());

  UPDATE public.subscription_invoices i
  SET status = 'paid', paid_at = clock_timestamp()
  WHERE i.number = p_invoice_number;

  v_cause := current_setting('mada.subscription_cause', true);
  v_by := current_setting('mada.subscription_by', true);
  v_limit_by := current_setting('mada.seat_limit_by', true);
  PERFORM set_config('mada.subscription_cause', 'payment', true);
  PERFORM set_config('mada.subscription_by', p_by, true);
  PERFORM set_config('mada.seat_limit_by', p_by, true);
  UPDATE public.subscriptions s
  SET status = 'active',
      plan_code = v_bank.plan_code,
      plan_version = v_bank.plan_version,
      seats = v_bank.seats,
      price_per_seat_override_halalas = v_unit,
      current_period_start = v_invoice.period_start,
      current_period_end = v_invoice.period_end,
      reason = CASE WHEN v_bank.kind = 'start' THEN NULL ELSE s.reason END
  WHERE s.clinic_id = p_clinic_id;
  PERFORM set_config('mada.subscription_cause', coalesce(v_cause, ''), true);
  PERFORM set_config('mada.subscription_by', coalesce(v_by, ''), true);
  PERFORM set_config('mada.seat_limit_by', coalesce(v_limit_by, ''), true);

  RETURN jsonb_build_object(
    'result', 'recorded',
    'attempt_id', v_attempt_id,
    'invoice_number', p_invoice_number,
    'kind', v_bank.kind,
    'period_start', v_invoice.period_start,
    'period_end', v_invoice.period_end
  );
END
$$;

REVOKE EXECUTE ON FUNCTION public.bank_invoice_issue(text, integer, integer, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.bank_transfer_record(text, integer, integer, text, date, text) FROM PUBLIC;
