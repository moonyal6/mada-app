-- Renewal payment (#140, 140b).
--
-- The database half of paying an unpaid renewal invoice by hand. Two new
-- functions and three replaced ones. No table, column, grant, policy or trigger
-- changes, and nothing calls the new behaviour yet (140c wires the route, the
-- page and the banner).
--
-- New writers. renewal_pay_begin(clinic, actor) tells the owner of a past_due or
-- read_only clinic whether the current renewal invoice can be paid on the
-- provider's hosted page, and writes nothing. renewal_pay_record(clinic, actor,
-- invoice number, payment id, redirect) calls it again, and when the answer is
-- still ready it writes one pending card attempt on that invoice and one
-- subscription_checkouts row that names it. Both are SECURITY DEFINER, plpgsql,
-- VOLATILE, with search_path = public, pg_temp as their only setting. EXECUTE is
-- revoked from PUBLIC and granted to mada_app.
--
-- A renewal invoice can be paid while the status is past_due or read_only, it is
-- the invoice of the current period, it is open, it has no succeeded attempt and
-- its month has not ended (its period end is later than public.billing_now()).
-- A pending charge attempt, one no checkout row names, answers in_progress and
-- is checked before the month, so a charge left pending is never hidden. A
-- pending hosted attempt started in the last 15 minutes answers existing.
--
-- Replaced writers. checkout_begin, checkout_record and checkout_paid are 0023's
-- text, replaced in place with the same signature and attributes. What changes:
--   1. checkout_begin answers not_allowed when the clinic is read_only and its
--      current renewal invoice is open with its month still running (whether or
--      not an attempt succeeded), or when any open renewal invoice of the clinic
--      has a pending charge attempt, in any status. Its existing lookup skips a
--      checkout that sits on a renewal invoice.
--   2. checkout_record voids an open invoice that has a checkout row or a
--      renewal row.
--   3. checkout_paid also reads current_period_end. When the checkout's invoice
--      is a renewal invoice it applies the payment only if the invoice is open,
--      the status is active, past_due or read_only, the period still ends on the
--      renewal date and the invoice's month has not ended. Applying marks the
--      invoice paid, sets the cause to payment around the one statement that
--      changes the subscription, sets the status to active with the period of the
--      invoice, and replaces the saved card and token. Plan, version, seats and
--      override are not touched and the plan-active check is not made. Any other
--      answer is not_applied, with only the attempt changed.
-- The period always starts at the original renewal date. Decision and attempt
-- times added here use public.billing_now(); 0023's other now() uses stay.
--
-- Same traps as 0024: no comments inside a function body, every table in a body
-- written public.name, no function name starting with the subscription prefix, no
-- standalone word for the clinical table in the code, and none of the words the
-- body scans refuse. The DO guard below is 0024's: the definer functions read
-- tables under FORCE row-level security with no clinic context, so the owner
-- must be a superuser or BYPASSRLS.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0026 defines SECURITY DEFINER functions that read memberships, subscriptions, card tokens and the invoice tables, which are under row-level security, with no clinic context. Owned by a role that is neither a superuser nor BYPASSRLS they would see no rows and issue duplicate invoice numbers. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE FUNCTION public.renewal_pay_begin(p_clinic_id text, p_actor_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sub public.subscriptions;
  v_renewal public.subscription_renewals;
  v_invoice public.subscription_invoices;
  v_found text;
  v_url text;
  v_desc text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'a renewal payment needs a clinic and an actor' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.staff_id = p_actor_id AND m.clinic_id = p_clinic_id
      AND m.role = 'owner' AND m.deactivated_at IS NULL
  ) THEN
    RETURN jsonb_build_object('result', 'forbidden');
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id
  FOR NO KEY UPDATE OF s;
  IF NOT FOUND OR v_sub.status NOT IN ('past_due', 'read_only') OR v_sub.current_period_end IS NULL THEN
    RETURN jsonb_build_object('result', 'nothing_due');
  END IF;

  SELECT r.* INTO v_renewal
  FROM public.subscription_renewals r
  WHERE r.clinic_id = p_clinic_id AND r.period_start = v_sub.current_period_end;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'nothing_due');
  END IF;

  SELECT i.* INTO v_invoice
  FROM public.subscription_invoices i
  WHERE i.number = v_renewal.invoice_number AND i.clinic_id = p_clinic_id;
  IF v_invoice.status <> 'open' OR EXISTS (
    SELECT 1 FROM public.subscription_invoice_attempts a
    WHERE a.invoice_number = v_invoice.number AND a.clinic_id = p_clinic_id AND a.status = 'succeeded'
  ) THEN
    RETURN jsonb_build_object('result', 'nothing_due');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.subscription_invoice_attempts a
    WHERE a.invoice_number = v_invoice.number AND a.clinic_id = p_clinic_id AND a.status = 'pending'
      AND NOT EXISTS (
        SELECT 1 FROM public.subscription_checkouts c
        WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id)
  ) THEN
    RETURN jsonb_build_object('result', 'in_progress', 'invoice_number', v_invoice.number);
  END IF;

  IF NOT (v_invoice.period_end > public.billing_now()) THEN
    RETURN jsonb_build_object('result', 'nothing_due');
  END IF;

  SELECT c.payment_id, c.redirect_url INTO v_found, v_url
  FROM public.subscription_invoice_attempts a
  JOIN public.subscription_checkouts c ON c.payment_id = a.reference AND c.clinic_id = a.clinic_id
  WHERE a.invoice_number = v_invoice.number AND a.clinic_id = p_clinic_id AND a.status = 'pending'
    AND a.started_at > public.billing_now() - interval '15 minutes'
  ORDER BY a.started_at DESC, c.payment_id DESC
  LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('result', 'existing', 'invoice_number', v_invoice.number,
      'amount_halalas', v_invoice.total_halalas, 'payment_id', v_found, 'redirect_url', v_url);
  END IF;

  SELECT l.description INTO v_desc
  FROM public.subscription_invoice_lines l
  WHERE l.invoice_number = v_invoice.number AND l.clinic_id = p_clinic_id AND l.line_no = 1;

  RETURN jsonb_build_object('result', 'ready', 'invoice_number', v_invoice.number,
    'amount_halalas', v_invoice.total_halalas, 'description', v_desc);
END
$$;

CREATE FUNCTION public.renewal_pay_record(
  p_clinic_id text, p_actor_id text, p_invoice_number integer, p_payment_id text, p_redirect_url text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_begin jsonb;
  v_sub public.subscriptions;
  v_seats integer;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = ''
     OR p_invoice_number IS NULL
     OR p_payment_id IS NULL OR btrim(p_payment_id) = ''
     OR p_redirect_url IS NULL OR p_redirect_url !~ '^https?://' THEN
    RAISE EXCEPTION 'a recorded renewal payment needs every argument and an http or https redirect' USING ERRCODE = '22023';
  END IF;

  v_begin := public.renewal_pay_begin(p_clinic_id, p_actor_id);
  IF v_begin->>'result' <> 'ready' THEN
    RETURN v_begin;
  END IF;
  IF p_invoice_number <> (v_begin->>'invoice_number')::integer THEN
    RETURN jsonb_build_object('result', 'changed');
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id;

  SELECT l.quantity INTO v_seats
  FROM public.subscription_invoice_lines l
  WHERE l.invoice_number = p_invoice_number AND l.clinic_id = p_clinic_id AND l.line_no = 1;

  INSERT INTO public.subscription_invoice_attempts(invoice_number, clinic_id, method, reference,
    amount_halalas, status, started_at)
  VALUES (p_invoice_number, p_clinic_id, 'card', p_payment_id, (v_begin->>'amount_halalas')::integer,
    'pending', public.billing_now());

  INSERT INTO public.subscription_checkouts(payment_id, clinic_id, invoice_number, plan_code,
    plan_version, seats, started_by, redirect_url, created_at)
  VALUES (p_payment_id, p_clinic_id, p_invoice_number, v_sub.plan_code, v_sub.plan_version, v_seats,
    p_actor_id, p_redirect_url, now());

  RETURN jsonb_build_object('result', 'recorded', 'invoice_number', p_invoice_number);
END
$$;

CREATE OR REPLACE FUNCTION public.checkout_begin(p_clinic_id text, p_actor_id text, p_plan_code text, p_seats integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status text;
  v_plan public.plans;
  v_amount bigint;
  v_found text;
  v_url text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = ''
     OR p_plan_code IS NULL OR btrim(p_plan_code) = ''
     OR p_seats IS NULL THEN
    RAISE EXCEPTION 'a checkout needs a clinic, an actor, a plan and a seat count' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.staff_id = p_actor_id AND m.clinic_id = p_clinic_id
      AND m.role = 'owner' AND m.deactivated_at IS NULL
  ) THEN
    RETURN jsonb_build_object('result', 'forbidden');
  END IF;

  SELECT s.status INTO v_status
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id
  FOR NO KEY UPDATE OF s;
  IF v_status IS NULL OR v_status NOT IN ('trialing', 'comped', 'read_only') THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;

  IF (v_status = 'read_only' AND EXISTS (
        SELECT 1
        FROM public.subscriptions s
        JOIN public.subscription_renewals r ON r.clinic_id = s.clinic_id AND r.period_start = s.current_period_end
        JOIN public.subscription_invoices i ON i.number = r.invoice_number AND i.clinic_id = r.clinic_id
        WHERE s.clinic_id = p_clinic_id AND i.status = 'open' AND i.period_end > public.billing_now()))
     OR EXISTS (
        SELECT 1
        FROM public.subscription_renewals r
        JOIN public.subscription_invoices i ON i.number = r.invoice_number AND i.clinic_id = r.clinic_id
        JOIN public.subscription_invoice_attempts a ON a.invoice_number = i.number AND a.clinic_id = i.clinic_id
        WHERE r.clinic_id = p_clinic_id AND i.status = 'open' AND a.status = 'pending'
          AND NOT EXISTS (
            SELECT 1 FROM public.subscription_checkouts c
            WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id)) THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;

  SELECT p.* INTO v_plan
  FROM public.plans p
  WHERE p.code = p_plan_code AND p.active AND p.public
  ORDER BY p.version DESC
  LIMIT 1
  FOR SHARE OF p;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'invalid_plan');
  END IF;

  IF p_seats < v_plan.min_seats OR p_seats > v_plan.max_seats THEN
    RETURN jsonb_build_object('result', 'seats_out_of_range', 'min', v_plan.min_seats, 'max', v_plan.max_seats);
  END IF;

  SELECT c.payment_id, c.redirect_url INTO v_found, v_url
  FROM public.subscription_checkouts c
  JOIN public.subscription_invoice_attempts a
    ON a.method = 'card' AND a.reference = c.payment_id AND a.clinic_id = c.clinic_id
  JOIN public.subscription_invoices i
    ON i.number = c.invoice_number AND i.clinic_id = c.clinic_id
  WHERE c.clinic_id = p_clinic_id
    AND c.plan_code = v_plan.code AND c.plan_version = v_plan.version AND c.seats = p_seats
    AND a.status = 'pending' AND i.status = 'open'
    AND c.created_at > now() - interval '15 minutes'
    AND NOT EXISTS (
      SELECT 1 FROM public.subscription_renewals r
      WHERE r.invoice_number = c.invoice_number AND r.clinic_id = c.clinic_id)
  ORDER BY c.created_at DESC, c.payment_id DESC
  LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('result', 'existing', 'payment_id', v_found, 'redirect_url', v_url);
  END IF;

  v_amount := v_plan.price_per_seat_halalas::bigint * p_seats;
  IF v_amount > 2147483647 THEN
    RAISE EXCEPTION 'the amount does not fit an integer' USING ERRCODE = '22003';
  END IF;

  RETURN jsonb_build_object(
    'result', 'ready',
    'plan_version', v_plan.version,
    'amount_halalas', v_amount,
    'description', 'اشتراك مدى الشهري: ' || v_plan.name_ar
  );
END
$$;

CREATE OR REPLACE FUNCTION public.checkout_record(
  p_clinic_id text, p_actor_id text, p_plan_code text, p_plan_version integer,
  p_seats integer, p_payment_id text, p_redirect_url text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_begin jsonb;
  v_amount bigint;
  v_unit integer;
  v_number integer;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = ''
     OR p_plan_code IS NULL OR btrim(p_plan_code) = ''
     OR p_plan_version IS NULL OR p_seats IS NULL
     OR p_payment_id IS NULL OR btrim(p_payment_id) = ''
     OR p_redirect_url IS NULL OR p_redirect_url !~ '^https?://' THEN
    RAISE EXCEPTION 'a recorded checkout needs every argument and an http or https redirect' USING ERRCODE = '22023';
  END IF;

  v_begin := public.checkout_begin(p_clinic_id, p_actor_id, p_plan_code, p_seats);
  IF v_begin->>'result' <> 'ready' THEN
    RETURN v_begin;
  END IF;
  IF p_plan_version <> (v_begin->>'plan_version')::integer THEN
    RETURN jsonb_build_object('result', 'plan_changed');
  END IF;

  v_amount := (v_begin->>'amount_halalas')::bigint;
  SELECT p.price_per_seat_halalas INTO v_unit
  FROM public.plans p
  WHERE p.code = p_plan_code AND p.version = p_plan_version;

  UPDATE public.subscription_invoices i
  SET status = 'void', voided_at = clock_timestamp(), void_reason = 'superseded by a new checkout'
  WHERE i.clinic_id = p_clinic_id AND i.status = 'open'
    AND (EXISTS (
      SELECT 1 FROM public.subscription_checkouts c
      WHERE c.invoice_number = i.number AND c.clinic_id = i.clinic_id
    ) OR EXISTS (
      SELECT 1 FROM public.subscription_renewals r
      WHERE r.invoice_number = i.number AND r.clinic_id = i.clinic_id
    ));

  INSERT INTO public.subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas,
    vat_rate_basis_points, vat_halalas, total_halalas, status)
  VALUES (p_clinic_id, now(), public.billing_period_end(now()), v_amount, 0, 0, v_amount, 'open')
  RETURNING number INTO v_number;

  INSERT INTO public.subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description,
    quantity, unit_price_halalas, amount_halalas)
  VALUES (v_number, p_clinic_id, 1, 'seats', v_begin->>'description', p_seats, v_unit, v_amount);

  INSERT INTO public.subscription_invoice_attempts(invoice_number, clinic_id, method, reference,
    amount_halalas, status, started_at)
  VALUES (v_number, p_clinic_id, 'card', p_payment_id, v_amount, 'pending', now());

  INSERT INTO public.subscription_checkouts(payment_id, clinic_id, invoice_number, plan_code,
    plan_version, seats, started_by, redirect_url, created_at)
  VALUES (p_payment_id, p_clinic_id, v_number, p_plan_code, p_plan_version, p_seats,
    p_actor_id, p_redirect_url, now());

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

  SELECT s.status, s.current_period_end INTO v_status, v_period_end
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

REVOKE EXECUTE ON FUNCTION public.renewal_pay_begin(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.renewal_pay_record(text, text, integer, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.renewal_pay_begin(text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.renewal_pay_record(text, text, integer, text, text) TO mada_app;
