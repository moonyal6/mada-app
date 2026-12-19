-- Plan change payment (#141, 141b).
--
-- The database half of paying for an immediate plan or seat change on the
-- provider's hosted page. One new function and one replaced one. No table,
-- column, grant, policy or trigger changes, and nothing calls the new behaviour
-- yet (141c wires the routes and the page).
--
-- New writer. plan_change_record(clinic, actor, plan code, plan version, seats,
-- amount, payment id, redirect) calls plan_change_begin again. Anything but
-- ready is returned as it is. When the plan version or the amount differs from
-- begin's it answers changed and writes nothing. Otherwise it voids the clinic's
-- other open change invoices, then writes one open invoice for the change with
-- one proration line, one pending card attempt, one subscription_checkouts row
-- that names it and one immediate row in subscription_changes. It is SECURITY
-- DEFINER, plpgsql, VOLATILE, with search_path = public, pg_temp as its only
-- setting. EXECUTE is revoked from PUBLIC and granted to mada_app.
--
-- Replaced writer. checkout_paid is 0026's text, replaced in place with the same
-- signature and attributes. What changes: it also reads the plan, version, seats
-- and price override of the subscription, and a new branch, after the renewal
-- branch and before the first-checkout branch, handles an invoice that has an
-- immediate change row. The payment is applied only when the invoice is open, the
-- status is active, the period still ends on the change's date and that date is
-- later than public.billing_now(), the plan, version and seats still equal the
-- change's from-state, there is no price override, and either the plan did not
-- change or the target version is still active. Applying marks the invoice paid,
-- sets the cause to payment around the one statement that moves the plan,
-- version and seats, and replaces the saved card and token. Status, period,
-- override and reason are not touched. Any other answer is not_applied, with only
-- the attempt changed.
-- Decision and attempt times use public.billing_now(); created_at uses now().
--
-- Same traps as 0026: no comments inside a function body, every table in a body
-- written public.name, no function name starting with the subscription prefix, no
-- standalone word for the clinical table in the code, and none of the words the
-- body scans refuse. The DO guard below is 0026's: the definer functions read
-- tables under FORCE row-level security with no clinic context, so the owner
-- must be a superuser or BYPASSRLS.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0028 defines SECURITY DEFINER functions that read memberships, subscriptions, card tokens and the invoice tables, which are under row-level security, with no clinic context. Owned by a role that is neither a superuser nor BYPASSRLS they would see no rows and issue duplicate invoice numbers. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE FUNCTION public.plan_change_record(
  p_clinic_id text, p_actor_id text, p_plan_code text, p_plan_version integer,
  p_seats integer, p_amount integer, p_payment_id text, p_redirect_url text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_begin jsonb;
  v_sub public.subscriptions;
  v_u0 integer;
  v_u1 integer;
  v_number integer;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = ''
     OR p_plan_code IS NULL OR btrim(p_plan_code) = ''
     OR p_plan_version IS NULL OR p_seats IS NULL OR p_amount IS NULL
     OR p_payment_id IS NULL OR btrim(p_payment_id) = ''
     OR p_redirect_url IS NULL OR p_redirect_url !~ '^https?://' THEN
    RAISE EXCEPTION 'a recorded plan change needs every argument and an http or https redirect' USING ERRCODE = '22023';
  END IF;

  v_begin := public.plan_change_begin(p_clinic_id, p_actor_id, p_plan_code, p_seats);
  IF v_begin->>'result' <> 'ready' THEN
    RETURN v_begin;
  END IF;
  IF p_plan_version <> (v_begin->>'plan_version')::integer
     OR p_amount <> (v_begin->>'amount_halalas')::integer THEN
    RETURN jsonb_build_object('result', 'changed');
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id;

  SELECT p.price_per_seat_halalas INTO v_u0
  FROM public.plans p
  WHERE p.code = v_sub.plan_code AND p.version = v_sub.plan_version;

  SELECT p.price_per_seat_halalas INTO v_u1
  FROM public.plans p
  WHERE p.code = p_plan_code AND p.version = p_plan_version;

  UPDATE public.subscription_invoices i
  SET status = 'void', voided_at = clock_timestamp(), void_reason = 'superseded by a new change'
  WHERE i.clinic_id = p_clinic_id AND i.status = 'open'
    AND EXISTS (
      SELECT 1 FROM public.subscription_changes c
      WHERE c.invoice_number = i.number AND c.clinic_id = i.clinic_id AND c.kind = 'immediate'
    );

  INSERT INTO public.subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas,
    vat_rate_basis_points, vat_halalas, total_halalas, status)
  VALUES (p_clinic_id, public.billing_now(), v_sub.current_period_end, p_amount, 0, 0, p_amount, 'open')
  RETURNING number INTO v_number;

  IF p_plan_code = v_sub.plan_code THEN
    INSERT INTO public.subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description,
      quantity, unit_price_halalas, amount_halalas)
    VALUES (v_number, p_clinic_id, 1, 'proration', v_begin->>'description', p_seats - v_sub.seats, v_u0, p_amount);
  ELSE
    INSERT INTO public.subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description,
      quantity, unit_price_halalas, amount_halalas)
    VALUES (v_number, p_clinic_id, 1, 'proration', v_begin->>'description', p_seats, v_u1, p_amount);
  END IF;

  INSERT INTO public.subscription_invoice_attempts(invoice_number, clinic_id, method, reference,
    amount_halalas, status, started_at)
  VALUES (v_number, p_clinic_id, 'card', p_payment_id, p_amount, 'pending', public.billing_now());

  INSERT INTO public.subscription_checkouts(payment_id, clinic_id, invoice_number, plan_code,
    plan_version, seats, started_by, redirect_url, created_at)
  VALUES (p_payment_id, p_clinic_id, v_number, p_plan_code, p_plan_version, p_seats,
    p_actor_id, p_redirect_url, now());

  INSERT INTO public.subscription_changes(clinic_id, kind, period_end, from_plan_code, from_plan_version,
    from_seats, to_plan_code, to_plan_version, to_seats, invoice_number, requested_by, created_at)
  VALUES (p_clinic_id, 'immediate', v_sub.current_period_end, v_sub.plan_code, v_sub.plan_version,
    v_sub.seats, p_plan_code, p_plan_version, p_seats, v_number, p_actor_id, now());

  RETURN jsonb_build_object('result', 'recorded', 'invoice_number', v_number);
END
$$;

CREATE OR REPLACE FUNCTION public.checkout_paid(
  p_payment_id text, p_amount integer, p_token text, p_brand text, p_last4 text,
  p_exp_month integer, p_exp_year integer)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_checkout public.subscription_checkouts;
  v_attempt public.subscription_invoice_attempts;
  v_invoice public.subscription_invoices;
  v_status text;
  v_period_end timestamptz;
  v_renewal public.subscription_renewals;
  v_plan_active boolean;
  v_saved text;
  v_plan_code text;
  v_plan_version integer;
  v_seats integer;
  v_override integer;
  v_change public.subscription_changes;
BEGIN
  IF p_payment_id IS NULL OR btrim(p_payment_id) = '' OR p_token IS NULL OR btrim(p_token) = '' THEN
    RAISE EXCEPTION 'a payment needs its id and a card token' USING ERRCODE = '22023';
  END IF;

  SELECT c.* INTO v_checkout
  FROM public.subscription_checkouts c
  WHERE c.payment_id = p_payment_id;
  IF NOT FOUND THEN
    RETURN 'unknown_payment';
  END IF;

  SELECT s.status, s.current_period_end, s.plan_code, s.plan_version, s.seats, s.price_per_seat_override_halalas
  INTO v_status, v_period_end, v_plan_code, v_plan_version, v_seats, v_override
  FROM public.subscriptions s
  WHERE s.clinic_id = v_checkout.clinic_id
  FOR NO KEY UPDATE OF s;

  SELECT p.active INTO v_plan_active
  FROM public.plans p
  WHERE p.code = v_checkout.plan_code AND p.version = v_checkout.plan_version
  FOR SHARE OF p;

  SELECT a.* INTO v_attempt
  FROM public.subscription_invoice_attempts a
  WHERE a.method = 'card' AND a.reference = p_payment_id AND a.clinic_id = v_checkout.clinic_id
  FOR UPDATE OF a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the checkout % has no card attempt', p_payment_id USING ERRCODE = '55000';
  END IF;

  SELECT i.* INTO v_invoice
  FROM public.subscription_invoices i
  WHERE i.number = v_checkout.invoice_number AND i.clinic_id = v_checkout.clinic_id
  FOR UPDATE OF i;

  IF v_attempt.status = 'succeeded' THEN
    IF v_invoice.status = 'paid' THEN
      RETURN 'already_activated';
    END IF;
    RETURN 'already_not_applied';
  END IF;
  IF v_attempt.status = 'failed' THEN
    RETURN 'conflict';
  END IF;
  IF p_amount IS DISTINCT FROM v_attempt.amount_halalas THEN
    RETURN 'amount_mismatch';
  END IF;

  UPDATE public.subscription_invoice_attempts a
  SET status = 'succeeded', finished_at = clock_timestamp()
  WHERE a.id = v_attempt.id;

  SELECT r.* INTO v_renewal
  FROM public.subscription_renewals r
  WHERE r.invoice_number = v_invoice.number AND r.clinic_id = v_invoice.clinic_id;
  IF FOUND THEN
    IF v_invoice.status = 'open'
       AND v_status IN ('active', 'past_due', 'read_only')
       AND v_period_end = v_renewal.period_start
       AND v_invoice.period_end > public.billing_now() THEN
      UPDATE public.subscription_invoices i
      SET status = 'paid', paid_at = clock_timestamp()
      WHERE i.number = v_invoice.number;

      v_saved := current_setting('mada.subscription_cause', true);
      PERFORM set_config('mada.subscription_cause', 'payment', true);
      UPDATE public.subscriptions s
      SET status = 'active',
          current_period_start = v_invoice.period_start,
          current_period_end = v_invoice.period_end
      WHERE s.clinic_id = v_checkout.clinic_id;
      PERFORM set_config('mada.subscription_cause', coalesce(v_saved, ''), true);

      INSERT INTO public.subscription_cards(clinic_id, payment_id, brand, last4, exp_month, exp_year, saved_at)
      VALUES (v_checkout.clinic_id, p_payment_id, p_brand, p_last4, p_exp_month, p_exp_year, clock_timestamp())
      ON CONFLICT (clinic_id) DO UPDATE SET
        payment_id = EXCLUDED.payment_id,
        brand = EXCLUDED.brand,
        last4 = EXCLUDED.last4,
        exp_month = EXCLUDED.exp_month,
        exp_year = EXCLUDED.exp_year,
        saved_at = EXCLUDED.saved_at;

      INSERT INTO public.subscription_card_tokens(clinic_id, token, saved_at)
      VALUES (v_checkout.clinic_id, p_token, clock_timestamp())
      ON CONFLICT (clinic_id) DO UPDATE SET
        token = EXCLUDED.token,
        saved_at = EXCLUDED.saved_at;

      RETURN 'activated';
    END IF;
    RETURN 'not_applied';
  END IF;

  SELECT c.* INTO v_change
  FROM public.subscription_changes c
  WHERE c.invoice_number = v_invoice.number AND c.clinic_id = v_invoice.clinic_id
    AND c.kind = 'immediate';
  IF FOUND THEN
    IF v_invoice.status = 'open'
       AND v_status = 'active'
       AND v_period_end = v_change.period_end
       AND v_change.period_end > public.billing_now()
       AND v_plan_code = v_change.from_plan_code
       AND v_plan_version = v_change.from_plan_version
       AND v_seats = v_change.from_seats
       AND v_override IS NULL
       AND ((v_change.to_plan_code = v_change.from_plan_code
             AND v_change.to_plan_version = v_change.from_plan_version)
            OR v_plan_active IS TRUE) THEN
      UPDATE public.subscription_invoices i
      SET status = 'paid', paid_at = clock_timestamp()
      WHERE i.number = v_invoice.number;

      v_saved := current_setting('mada.subscription_cause', true);
      PERFORM set_config('mada.subscription_cause', 'payment', true);
      UPDATE public.subscriptions s
      SET plan_code = v_change.to_plan_code,
          plan_version = v_change.to_plan_version,
          seats = v_change.to_seats
      WHERE s.clinic_id = v_checkout.clinic_id;
      PERFORM set_config('mada.subscription_cause', coalesce(v_saved, ''), true);

      INSERT INTO public.subscription_cards(clinic_id, payment_id, brand, last4, exp_month, exp_year, saved_at)
      VALUES (v_checkout.clinic_id, p_payment_id, p_brand, p_last4, p_exp_month, p_exp_year, clock_timestamp())
      ON CONFLICT (clinic_id) DO UPDATE SET
        payment_id = EXCLUDED.payment_id,
        brand = EXCLUDED.brand,
        last4 = EXCLUDED.last4,
        exp_month = EXCLUDED.exp_month,
        exp_year = EXCLUDED.exp_year,
        saved_at = EXCLUDED.saved_at;

      INSERT INTO public.subscription_card_tokens(clinic_id, token, saved_at)
      VALUES (v_checkout.clinic_id, p_token, clock_timestamp())
      ON CONFLICT (clinic_id) DO UPDATE SET
        token = EXCLUDED.token,
        saved_at = EXCLUDED.saved_at;

      RETURN 'activated';
    END IF;
    RETURN 'not_applied';
  END IF;

  IF v_invoice.status = 'open'
     AND v_status IN ('trialing', 'comped', 'read_only')
     AND v_plan_active IS TRUE THEN
    UPDATE public.subscription_invoices i
    SET status = 'paid', paid_at = clock_timestamp()
    WHERE i.number = v_invoice.number;

    v_saved := current_setting('mada.subscription_cause', true);
    PERFORM set_config('mada.subscription_cause', 'payment', true);
    UPDATE public.subscriptions s
    SET status = 'active',
        plan_code = v_checkout.plan_code,
        plan_version = v_checkout.plan_version,
        seats = v_checkout.seats,
        price_per_seat_override_halalas = NULL,
        current_period_start = v_invoice.period_start,
        current_period_end = v_invoice.period_end,
        reason = NULL
    WHERE s.clinic_id = v_checkout.clinic_id;
    PERFORM set_config('mada.subscription_cause', coalesce(v_saved, ''), true);

    INSERT INTO public.subscription_cards(clinic_id, payment_id, brand, last4, exp_month, exp_year, saved_at)
    VALUES (v_checkout.clinic_id, p_payment_id, p_brand, p_last4, p_exp_month, p_exp_year, clock_timestamp())
    ON CONFLICT (clinic_id) DO UPDATE SET
      payment_id = EXCLUDED.payment_id,
      brand = EXCLUDED.brand,
      last4 = EXCLUDED.last4,
      exp_month = EXCLUDED.exp_month,
      exp_year = EXCLUDED.exp_year,
      saved_at = EXCLUDED.saved_at;

    INSERT INTO public.subscription_card_tokens(clinic_id, token, saved_at)
    VALUES (v_checkout.clinic_id, p_token, clock_timestamp())
    ON CONFLICT (clinic_id) DO UPDATE SET
      token = EXCLUDED.token,
      saved_at = EXCLUDED.saved_at;

    RETURN 'activated';
  END IF;

  RETURN 'not_applied';
END
$$;

REVOKE EXECUTE ON FUNCTION public.plan_change_record(text, text, text, integer, integer, integer, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.plan_change_record(text, text, text, integer, integer, integer, text, text) TO mada_app;
