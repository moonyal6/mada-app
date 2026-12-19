-- Checkout (#138, 138a).
--
-- Start a paid plan. Three new tables: subscription_checkouts, subscription_cards
-- and subscription_card_tokens. Six new functions: two trigger-side helpers
-- (checkout_refuse, billing_period_end) and four SECURITY DEFINER writers
-- (checkout_begin, checkout_record, checkout_paid, checkout_declined). One grant:
-- SELECT on subscription_cards to mada_app. No existing table, column, grant,
-- policy, function or trigger changes. Nothing calls these yet (138b wires the
-- routes).
--
-- Tables. subscription_checkouts is one row per hosted payment and is
-- immutable: it keeps the plan version, the seats, who started it and the
-- redirect. Two triggers refuse UPDATE, DELETE and TRUNCATE (55000). Its
-- UNIQUE (payment_id, clinic_id) exists so the card can reference both columns:
-- subscription_cards_checkout_fkey (payment_id, clinic_id) means a card can't
-- point at another clinic's checkout. There is no attempt column and no key to
-- the attempts table: the attempt of a checkout is found as the pair ('card',
-- payment_id) under 0022's UNIQUE (method, reference), and every read of it
-- also filters on the clinic. subscription_cards is the masked card, one per
-- clinic, readable by mada_app. subscription_card_tokens holds the provider's
-- token, one per clinic, and mada_app has no privilege on it at all (no column
-- grants either), so the token can't be read through the app role. All three
-- tables have ENABLE and FORCE row-level security and one clinic_isolation
-- policy FOR ALL with USING and WITH CHECK. No default, no identity, no serial.
--
-- Writers. All four are SECURITY DEFINER, plpgsql, VOLATILE, owned by the
-- owner role, with search_path = public, pg_temp as their only setting, and
-- every table in their bodies is written public.name. EXECUTE is revoked from
-- PUBLIC on all six functions and granted to mada_app on the four writers only.
-- checkout_refuse and billing_period_end are SECURITY INVOKER and nobody but
-- the owner may execute them (the owner calls billing_period_end through the
-- definer functions). The definer functions read memberships, subscriptions,
-- plans and the invoice tables under FORCE row-level security, with no clinic
-- context for the return route and the webhook, so the owner must be a
-- superuser or BYPASSRLS. The guard below refuses any other owner.
--
-- Contract. checkout_begin writes nothing. checkout_record writes the invoice
-- and everything that goes with it, and calls checkout_begin first, so it
-- trusts nothing from its caller. checkout_paid and checkout_declined settle a
-- hosted payment by its payment id.
--
-- Lock order, the same in every writer: the clinic's subscription row (FOR NO
-- KEY UPDATE), then the plan version row (FOR SHARE), then the card attempt
-- (FOR UPDATE), then the invoice, then the clinic row through 0019's trigger.
-- This is 0019's order, so there is no cycle with staff_add, staff_reactivate
-- or the scheduled job. Concurrent starts for one clinic take turns on the
-- subscription row. Looking a checkout up takes no lock: a checkout never
-- changes. The invoice number counter takes pg_advisory_xact_lock(3, 0) in
-- 0022's trigger, held to the end of the transaction, so the caller must keep
-- the provider call before checkout_record and the issuing transaction short.
--
-- Cause. Activation sets mada.subscription_cause to payment around the one
-- statement that changes the subscription, the way 0018 and 0019 do: save the
-- current value, set_config(..., true), restore it. It is never a function-level
-- setting of a custom mada.* name, which a non-superuser owner can't create
-- (42501). 0019's trigger then moves the clinic's seat limit and writes the
-- event with source payment, so no body here names the seat-limit column or
-- writes the clinics table or the seat-limit event table.
--
-- Settling is one function call, so success is one change. checkout_paid marks
-- the attempt succeeded, the invoice paid, the subscription active (plan,
-- seats, no price override, the invoice's period) and saves the card and then
-- the token, in that order. It has no EXCEPTION block: any error, including a
-- card CHECK failing, rolls the whole call back and leaves every table as it
-- was. A payment that arrives when the invoice is no longer open, the
-- subscription is no longer trialing, comped or read-only, or the plan version
-- is retired is recorded as a succeeded attempt and changes nothing else
-- (answer not_applied). Answers: unknown_payment, activated, not_applied,
-- already_activated, already_not_applied, conflict (the attempt failed first),
-- amount_mismatch. checkout_declined answers unknown_payment, declined, already,
-- conflict_paid (the attempt succeeded and the invoice is paid) and conflict
-- (the attempt succeeded and the invoice is not paid). The attempt is the only
-- row a decline changes.
--
-- Period. billing_period_end(start) is midnight in Asia/Riyadh on the Riyadh
-- date of start plus one calendar month. Postgres clamps the day: Jan 31 gives
-- Feb 28 or 29. Both conversions name the zone, so the session's TimeZone
-- doesn't matter.
--
-- An amount that doesn't fit an integer raises 22003. A NULL or empty argument
-- raises 22023.
--
-- Traps in tests that scan this file or the function bodies. Comments are
-- allowed in the file but none are allowed inside a function body (prosrc is
-- scanned). tests/plans-no-price.test.ts scans this file, comments included:
-- never write a write verb followed by the plans table, and never write a
-- price-named or halala-named identifier followed by an equals sign or a colon
-- and a digit. No function name starts with the subscription prefix. No table
-- name after FROM, JOIN, INTO or UPDATE in a body without public. in front.
-- No standalone word for the clinical table in the code (SI1).
--
-- A data-only pg_restore with triggers enabled fails on the invoice numbering
-- (0022); it needs --disable-triggers.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0023 defines SECURITY DEFINER functions that read memberships, subscriptions and the invoice tables, which are under row-level security, with no clinic context. Owned by a role that is neither a superuser nor BYPASSRLS they would see no rows and issue duplicate invoice numbers. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE TABLE subscription_checkouts(
  payment_id text NOT NULL,
  clinic_id text NOT NULL,
  invoice_number integer NOT NULL,
  plan_code text NOT NULL,
  plan_version integer NOT NULL,
  seats integer NOT NULL,
  started_by text NOT NULL,
  redirect_url text NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT subscription_checkouts_pkey PRIMARY KEY (payment_id),
  CONSTRAINT subscription_checkouts_payment_id_clinic_id_key UNIQUE (payment_id, clinic_id),
  CONSTRAINT subscription_checkouts_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_checkouts_invoice_fkey FOREIGN KEY (invoice_number, clinic_id) REFERENCES subscription_invoices(number, clinic_id),
  CONSTRAINT subscription_checkouts_plan_fkey FOREIGN KEY (plan_code, plan_version) REFERENCES plans(code, version),
  CONSTRAINT subscription_checkouts_started_by_fkey FOREIGN KEY (started_by) REFERENCES staff(id),
  CONSTRAINT subscription_checkouts_payment_id_check CHECK (btrim(payment_id) <> ''),
  CONSTRAINT subscription_checkouts_seats_check CHECK (seats > 0),
  CONSTRAINT subscription_checkouts_redirect_url_check CHECK (redirect_url ~ '^https?://')
);
ALTER TABLE subscription_checkouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_checkouts FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_checkouts FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TABLE subscription_cards(
  clinic_id text NOT NULL,
  payment_id text NOT NULL,
  brand text NOT NULL,
  last4 text NOT NULL,
  exp_month integer NOT NULL,
  exp_year integer NOT NULL,
  saved_at timestamptz NOT NULL,
  CONSTRAINT subscription_cards_pkey PRIMARY KEY (clinic_id),
  CONSTRAINT subscription_cards_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_cards_checkout_fkey FOREIGN KEY (payment_id, clinic_id) REFERENCES subscription_checkouts(payment_id, clinic_id),
  CONSTRAINT subscription_cards_brand_check CHECK (btrim(brand) <> ''),
  CONSTRAINT subscription_cards_last4_check CHECK (last4 ~ '^[0-9]{4}$'),
  CONSTRAINT subscription_cards_exp_month_check CHECK (exp_month BETWEEN 1 AND 12),
  CONSTRAINT subscription_cards_exp_year_check CHECK (exp_year BETWEEN 1000 AND 9999)
);
ALTER TABLE subscription_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_cards FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_cards FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TABLE subscription_card_tokens(
  clinic_id text NOT NULL,
  token text NOT NULL,
  saved_at timestamptz NOT NULL,
  CONSTRAINT subscription_card_tokens_pkey PRIMARY KEY (clinic_id),
  CONSTRAINT subscription_card_tokens_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_card_tokens_token_check CHECK (btrim(token) <> '')
);
ALTER TABLE subscription_card_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_card_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_card_tokens FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

GRANT SELECT ON subscription_cards TO mada_app;

CREATE FUNCTION public.checkout_refuse()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% on % is refused', TG_OP, TG_TABLE_NAME USING ERRCODE = '55000';
END
$$;

CREATE FUNCTION public.billing_period_end(p_start timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT (((p_start AT TIME ZONE 'Asia/Riyadh')::date + interval '1 month')::date)::timestamp AT TIME ZONE 'Asia/Riyadh'
$$;

CREATE TRIGGER subscription_checkouts_no_change
  BEFORE UPDATE OR DELETE ON subscription_checkouts
  FOR EACH ROW EXECUTE FUNCTION public.checkout_refuse();
CREATE TRIGGER subscription_checkouts_no_truncate
  BEFORE TRUNCATE ON subscription_checkouts
  FOR EACH STATEMENT EXECUTE FUNCTION public.checkout_refuse();

CREATE FUNCTION public.checkout_begin(p_clinic_id text, p_actor_id text, p_plan_code text, p_seats integer)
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

CREATE FUNCTION public.checkout_record(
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
    AND EXISTS (
      SELECT 1 FROM public.subscription_checkouts c
      WHERE c.invoice_number = i.number AND c.clinic_id = i.clinic_id
    );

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

CREATE FUNCTION public.checkout_paid(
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

  SELECT s.status INTO v_status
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

CREATE FUNCTION public.checkout_declined(p_payment_id text, p_code text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_checkout public.subscription_checkouts;
  v_attempt public.subscription_invoice_attempts;
  v_invoice_status text;
BEGIN
  IF p_payment_id IS NULL OR btrim(p_payment_id) = '' THEN
    RAISE EXCEPTION 'a payment needs its id' USING ERRCODE = '22023';
  END IF;

  SELECT c.* INTO v_checkout
  FROM public.subscription_checkouts c
  WHERE c.payment_id = p_payment_id;
  IF NOT FOUND THEN
    RETURN 'unknown_payment';
  END IF;

  PERFORM s.clinic_id
  FROM public.subscriptions s
  WHERE s.clinic_id = v_checkout.clinic_id
  FOR NO KEY UPDATE OF s;

  PERFORM p.code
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

  IF v_attempt.status = 'failed' THEN
    RETURN 'already';
  END IF;
  IF v_attempt.status = 'succeeded' THEN
    SELECT i.status INTO v_invoice_status
    FROM public.subscription_invoices i
    WHERE i.number = v_checkout.invoice_number AND i.clinic_id = v_checkout.clinic_id;
    IF v_invoice_status = 'paid' THEN
      RETURN 'conflict_paid';
    END IF;
    RETURN 'conflict';
  END IF;

  UPDATE public.subscription_invoice_attempts a
  SET status = 'failed',
      failure_code = coalesce(nullif(btrim(p_code), ''), 'declined'),
      finished_at = clock_timestamp()
  WHERE a.id = v_attempt.id;
  RETURN 'declined';
END
$$;

REVOKE EXECUTE ON FUNCTION public.checkout_refuse() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.billing_period_end(timestamptz) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.checkout_begin(text, text, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.checkout_record(text, text, text, integer, integer, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.checkout_paid(text, integer, text, text, text, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.checkout_declined(text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.checkout_begin(text, text, text, integer) TO mada_app;
GRANT EXECUTE ON FUNCTION public.checkout_record(text, text, text, integer, integer, text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.checkout_paid(text, integer, text, text, text, integer, integer) TO mada_app;
GRANT EXECUTE ON FUNCTION public.checkout_declined(text, text) TO mada_app;
