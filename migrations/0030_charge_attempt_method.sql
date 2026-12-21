-- 0030: Charge attempts are card attempts (#199).
--
-- A renewal invoice's charge attempt is now an attempt with method card that
-- no checkout row names. A bank transfer attempt is neither a charge nor a
-- hosted attempt, so it no longer counts as a charge, never makes a retry
-- window, and no longer blocks the hosted renewal payment or a checkout.
--
-- Four SECURITY DEFINER functions are replaced, each from its latest source:
--   renewal_due()                              from 0025
--   renewal_begin(text)                        from 0027
--   renewal_pay_begin(text, text)              from 0026
--   checkout_begin(text, text, text, integer)  from 0026
-- Each body is copied unchanged, except that a card-method test on the
-- attempt is added before each NOT EXISTS test on subscription_checkouts (9 lines in
-- all).
--
-- Nothing else changes: same signatures, owner, attributes and grants as the
-- sources. The hosted rule and the succeeded checks are untouched.
--
-- The DO guard below is 0024's: the definer functions read memberships,
-- subscriptions and card tables under FORCE row-level security with no clinic
-- context, so the owner must be a superuser or BYPASSRLS.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0030 replaces SECURITY DEFINER functions that read memberships, subscriptions and card tokens, which are under row-level security, with no clinic context. Owned by a role that is neither a superuser nor BYPASSRLS they would see no rows. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.renewal_due()
RETURNS text[]
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ids text[];
BEGIN
  SELECT coalesce(array_agg(s.clinic_id ORDER BY s.clinic_id COLLATE "C"), ARRAY[]::text[]) INTO v_ids
  FROM public.subscriptions s
  WHERE s.status IN ('active', 'past_due')
    AND s.current_period_end <= public.billing_now()
    AND (
      NOT EXISTS (
        SELECT 1 FROM public.subscription_renewals r
        WHERE r.clinic_id = s.clinic_id AND r.period_start = s.current_period_end
      )
      OR EXISTS (
        SELECT 1 FROM public.subscription_renewals r
        JOIN public.subscription_invoices i ON i.number = r.invoice_number AND i.clinic_id = r.clinic_id
        WHERE r.clinic_id = s.clinic_id AND r.period_start = s.current_period_end
          AND i.status = 'open'
          AND EXISTS (
            SELECT 1 FROM public.subscription_invoice_attempts a
            WHERE a.invoice_number = i.number AND a.clinic_id = i.clinic_id AND a.status = 'pending'
              AND a.method = 'card'
              AND NOT EXISTS (
                SELECT 1 FROM public.subscription_checkouts c
                WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
              )
          )
      )
      OR EXISTS (
        SELECT 1 FROM public.subscription_renewals r
        JOIN public.subscription_invoices i ON i.number = r.invoice_number AND i.clinic_id = r.clinic_id
        WHERE r.clinic_id = s.clinic_id AND r.period_start = s.current_period_end
          AND i.status = 'open'
          AND NOT EXISTS (
            SELECT 1 FROM public.subscription_invoice_attempts a
            WHERE a.invoice_number = i.number AND a.clinic_id = i.clinic_id AND a.status = 'succeeded'
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.subscription_invoice_attempts a
            WHERE a.invoice_number = i.number AND a.clinic_id = i.clinic_id AND a.status = 'pending'
              AND a.method = 'card'
              AND NOT EXISTS (
                SELECT 1 FROM public.subscription_checkouts c
                WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
              )
          )
          AND EXISTS (
            SELECT 1 FROM public.subscription_invoice_attempts a
            WHERE a.invoice_number = i.number AND a.clinic_id = i.clinic_id AND a.status = 'failed'
              AND a.method = 'card'
              AND NOT EXISTS (
                SELECT 1 FROM public.subscription_checkouts c
                WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
              )
          )
          AND public.renewal_window(r.period_start, public.billing_now()) BETWEEN 1 AND 3
          AND public.renewal_window(r.period_start, public.billing_now()) > (
            SELECT max(public.renewal_window(r.period_start, a.started_at))
            FROM public.subscription_invoice_attempts a
            WHERE a.invoice_number = i.number AND a.clinic_id = i.clinic_id
              AND a.method = 'card'
              AND NOT EXISTS (
                SELECT 1 FROM public.subscription_checkouts c
                WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.subscription_invoice_attempts a
            WHERE a.invoice_number = i.number AND a.clinic_id = i.clinic_id AND a.status = 'pending'
              AND a.started_at > public.billing_now() - interval '15 minutes'
              AND EXISTS (
                SELECT 1 FROM public.subscription_checkouts c
                WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
              )
          )
      )
    );
  RETURN v_ids;
END
$$;

CREATE OR REPLACE FUNCTION public.renewal_begin(p_clinic_id text)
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
  v_attempt public.subscription_invoice_attempts;
  v_token text;
  v_unit integer;
  v_name text;
  v_amount bigint;
  v_number integer;
  v_desc text;
  v_saved text;
  v_window integer;
  v_last integer;
  v_change public.subscription_changes;
  v_change_id bigint;
  v_target_active boolean;
  v_apply boolean := false;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = '' THEN
    RAISE EXCEPTION 'a renewal needs a clinic' USING ERRCODE = '22023';
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id
  FOR NO KEY UPDATE OF s;
  IF NOT FOUND
     OR v_sub.status NOT IN ('active', 'past_due')
     OR v_sub.current_period_end IS NULL
     OR v_sub.current_period_end > public.billing_now() THEN
    RETURN jsonb_build_object('result', 'not_due');
  END IF;

  SELECT r.* INTO v_renewal
  FROM public.subscription_renewals r
  WHERE r.clinic_id = p_clinic_id AND r.period_start = v_sub.current_period_end;
  IF NOT FOUND THEN
    v_change_id := public.plan_change_scheduled(p_clinic_id);
    IF v_change_id IS NOT NULL THEN
      SELECT c.* INTO v_change
      FROM public.subscription_changes c
      WHERE c.id = v_change_id;

      SELECT p.active INTO v_target_active
      FROM public.plans p
      WHERE p.code = v_change.to_plan_code AND p.version = v_change.to_plan_version
      FOR SHARE OF p;

      IF (v_change.to_plan_code = v_sub.plan_code AND v_change.to_plan_version = v_sub.plan_version)
         OR v_target_active IS TRUE THEN
        v_sub.plan_code := v_change.to_plan_code;
        v_sub.plan_version := v_change.to_plan_version;
        v_sub.seats := v_change.to_seats;
        v_apply := true;
      END IF;
    END IF;

    IF v_sub.seats < 1 THEN
      RETURN jsonb_build_object('result', 'not_billable');
    END IF;

    SELECT coalesce(v_sub.price_per_seat_override_halalas, p.price_per_seat_halalas), p.name_ar
      INTO v_unit, v_name
    FROM public.plans p
    WHERE p.code = v_sub.plan_code AND p.version = v_sub.plan_version;
    IF NOT FOUND OR v_unit IS NULL THEN
      RETURN jsonb_build_object('result', 'not_billable');
    END IF;

    v_amount := v_unit::bigint * v_sub.seats;
    IF v_amount > 2147483647 THEN
      RAISE EXCEPTION 'the amount does not fit an integer' USING ERRCODE = '22003';
    END IF;

    INSERT INTO public.subscription_invoices(clinic_id, period_start, period_end, subtotal_halalas,
      vat_rate_basis_points, vat_halalas, total_halalas, status)
    VALUES (p_clinic_id, v_sub.current_period_end, public.billing_period_end(v_sub.current_period_end),
      v_amount, 0, 0, v_amount, 'open')
    RETURNING number INTO v_number;

    INSERT INTO public.subscription_invoice_lines(invoice_number, clinic_id, line_no, kind, description,
      quantity, unit_price_halalas, amount_halalas)
    VALUES (v_number, p_clinic_id, 1, 'seats', 'اشتراك مدى الشهري: ' || v_name, v_sub.seats, v_unit, v_amount);

    INSERT INTO public.subscription_renewals(clinic_id, period_start, invoice_number, key_prefix, created_at)
    VALUES (p_clinic_id, v_sub.current_period_end, v_number,
      'rnw_' || replace(gen_random_uuid()::text, '-', ''), now())
    RETURNING * INTO v_renewal;

    IF v_apply THEN
      v_saved := current_setting('mada.subscription_cause', true);
      PERFORM set_config('mada.subscription_cause', 'payment', true);
      UPDATE public.subscriptions s
      SET plan_code = v_sub.plan_code, plan_version = v_sub.plan_version, seats = v_sub.seats
      WHERE s.clinic_id = p_clinic_id;
      PERFORM set_config('mada.subscription_cause', coalesce(v_saved, ''), true);
    END IF;
  END IF;

  PERFORM a.id
  FROM public.subscription_invoice_attempts a
  WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id
  FOR UPDATE OF a;

  SELECT i.* INTO v_invoice
  FROM public.subscription_invoices i
  WHERE i.number = v_renewal.invoice_number AND i.clinic_id = p_clinic_id
  FOR UPDATE OF i;
  IF v_invoice.status <> 'open' THEN
    RETURN jsonb_build_object('result', 'settled');
  END IF;

  SELECT t.token INTO v_token
  FROM public.subscription_card_tokens t
  WHERE t.clinic_id = p_clinic_id;

  IF EXISTS (
    SELECT 1 FROM public.subscription_invoice_attempts a
    WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id AND a.status = 'succeeded'
  ) THEN
    RETURN jsonb_build_object('result', 'settled');
  END IF;

  SELECT a.* INTO v_attempt
  FROM public.subscription_invoice_attempts a
  WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id AND a.status = 'pending'
    AND a.method = 'card'
    AND NOT EXISTS (
      SELECT 1 FROM public.subscription_checkouts c
      WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
    )
  ORDER BY a.id
  LIMIT 1;
  IF FOUND THEN
    IF v_token IS NULL THEN
      RETURN jsonb_build_object('result', 'no_card', 'invoice_number', v_renewal.invoice_number);
    END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM public.subscription_invoice_attempts a
      WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id AND a.status = 'failed'
        AND a.method = 'card'
        AND NOT EXISTS (
          SELECT 1 FROM public.subscription_checkouts c
          WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
        )
    ) THEN
      v_window := public.renewal_window(v_renewal.period_start, public.billing_now());
      SELECT max(public.renewal_window(v_renewal.period_start, a.started_at)) INTO v_last
      FROM public.subscription_invoice_attempts a
      WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id
        AND a.method = 'card'
        AND NOT EXISTS (
          SELECT 1 FROM public.subscription_checkouts c
          WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
        );
      IF v_window NOT BETWEEN 1 AND 3
         OR v_window <= v_last
         OR EXISTS (
           SELECT 1 FROM public.subscription_invoice_attempts a
           WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id AND a.status = 'pending'
             AND a.started_at > public.billing_now() - interval '15 minutes'
             AND EXISTS (
               SELECT 1 FROM public.subscription_checkouts c
               WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
             )
         ) THEN
        RETURN jsonb_build_object('result', 'already_failed');
      END IF;
      IF v_token IS NULL THEN
        RETURN jsonb_build_object('result', 'no_card', 'invoice_number', v_renewal.invoice_number);
      END IF;
    END IF;

    IF v_token IS NULL THEN
      IF v_sub.status = 'active' THEN
        v_saved := current_setting('mada.subscription_cause', true);
        PERFORM set_config('mada.subscription_cause', 'payment', true);
        UPDATE public.subscriptions s
        SET status = 'past_due'
        WHERE s.clinic_id = p_clinic_id;
        PERFORM set_config('mada.subscription_cause', coalesce(v_saved, ''), true);
      END IF;
      RETURN jsonb_build_object('result', 'no_card', 'invoice_number', v_renewal.invoice_number);
    END IF;

    INSERT INTO public.subscription_invoice_attempts(invoice_number, clinic_id, method, reference,
      amount_halalas, status, started_at)
    VALUES (v_renewal.invoice_number, p_clinic_id, 'card', NULL, v_invoice.total_halalas, 'pending', public.billing_now())
    RETURNING * INTO v_attempt;
  END IF;

  SELECT l.description INTO v_desc
  FROM public.subscription_invoice_lines l
  WHERE l.invoice_number = v_renewal.invoice_number AND l.clinic_id = p_clinic_id AND l.line_no = 1;

  RETURN jsonb_build_object(
    'result', 'charge',
    'attempt_id', v_attempt.id,
    'idempotency_key', v_renewal.key_prefix || '-' || v_attempt.id,
    'amount_halalas', v_invoice.total_halalas,
    'description', v_desc,
    'token', v_token,
    'invoice_number', v_renewal.invoice_number
  );
END
$$;

CREATE OR REPLACE FUNCTION public.renewal_pay_begin(p_clinic_id text, p_actor_id text)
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
      AND a.method = 'card'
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
          AND a.method = 'card'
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
