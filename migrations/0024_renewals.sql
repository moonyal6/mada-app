-- Renewals and webhooks (#139, 139a).
--
-- The database half of renewing a paid plan and recording provider events. Two
-- new tables: subscription_renewals and payment_webhook_events. Eight new
-- functions: two trigger-side helpers (payments_refuse, webhook_event_guard) and
-- six SECURITY DEFINER writers (renewal_due, renewal_begin, renewal_paid,
-- renewal_declined, webhook_receive, webhook_processed). No existing table,
-- column, grant, policy, function or trigger changes. Nothing calls these yet
-- (139b and 139c wire the renewal pass and the webhook).
--
-- Tables. subscription_renewals is one row per renewed period and is
-- immutable. Its primary key (clinic_id, period_start) is "once per period":
-- period_start is the current_period_end that ended. Its invoice is named by
-- subscription_renewals_invoice_fkey (invoice_number, clinic_id), so a renewal
-- can't point at another clinic's invoice. key_prefix is random and unique; the
-- idempotency key of a charge is the prefix, a dash and the attempt id.
-- payment_webhook_events is one row per verified provider event id, with a
-- delivery counter and, once Mada has decided what the event means, an outcome.
-- Both tables have ENABLE and FORCE row-level security and one clinic_isolation
-- policy FOR ALL with USING and WITH CHECK. No default, no identity, no serial,
-- and no grant to mada_app on either table: only the writers below reach them.
--
-- Immutability. payments_refuse raises 55000 on UPDATE or DELETE of a renewal
-- and on TRUNCATE of either table, and on DELETE of an event. webhook_event_guard
-- lets an event change only its delivery counter (upwards), its last delivery
-- time (forwards), a clinic that was NULL, and an outcome with its time that
-- were NULL. Everything else raises 55000, and so does a second outcome.
--
-- Writers. All six are SECURITY DEFINER, plpgsql, VOLATILE, owned by the owner
-- role, with search_path = public, pg_temp as their only setting, and every
-- table in their bodies is written public.name. EXECUTE is revoked from PUBLIC
-- on all eight functions and granted to mada_app on the six writers only. The
-- two helpers are SECURITY INVOKER and nobody but the owner may execute them.
-- The definer functions read memberships, subscriptions, plans and the invoice
-- tables under FORCE row-level security with no clinic context, so the owner
-- must be a superuser or BYPASSRLS. The guard below refuses any other owner.
-- Now is always the database's now(): no function takes a clock.
--
-- Contract. renewal_due is only a hint. renewal_begin writes the invoice, its
-- line, the renewal row and one pending attempt, in the caller's transaction,
-- before the card is charged; calling it again answers with the same attempt
-- and the same key. renewal_paid and renewal_declined settle that attempt.
-- Answers of renewal_begin: charge, no_card, not_due, settled, already_failed,
-- not_billable. Answers of renewal_paid: unknown_attempt, already_paid,
-- conflict, amount_mismatch, renewed, not_applied. Answers of renewal_declined:
-- unknown_attempt, already, conflict, past_due, declined. A payment that
-- arrives for a renewal that is no longer current is recorded as a succeeded
-- attempt and changes nothing else (not_applied). A decline never touches the
-- invoice and never moves the period end. webhook_receive stores and matches
-- an event and never touches an attempt, an invoice or a subscription.
--
-- Lock order, the same in every writer: the clinic's subscription row (FOR NO
-- KEY UPDATE), then the invoice's attempts (FOR UPDATE), then the invoice, then
-- the clinic row through 0019's trigger. This is 0023's order without the plan
-- row, so there is no cycle with checkout, staff_add, staff_reactivate or the
-- scheduled job. renewal_paid and renewal_declined find the attempt without a
-- lock first, to learn the clinic, and then lock the subscription row before
-- they read and lock the attempt again. The invoice number counter takes
-- pg_advisory_xact_lock(3, 0) in 0022's trigger, held to the end of the
-- transaction.
--
-- Cause. A renewal that moves the subscription sets mada.subscription_cause to
-- payment around the one statement that does it, the way 0018, 0019 and 0023 do:
-- save the current value, set_config(..., true), restore it. It is never a
-- function-level setting of a custom mada.* name, which a non-superuser owner
-- can't create (42501). No body here lists the seats column in a subscription
-- change, so 0019's seat trigger never fires from this file.
--
-- Errors. An amount that doesn't fit an integer raises 22003. A NULL or blank
-- argument raises 22023, before anything is written.
--
-- Traps in tests that scan this file or the function bodies. Comments are
-- allowed in the file but none are allowed inside a function body (prosrc is
-- scanned). tests/plans-no-price.test.ts scans this file, comments included:
-- never write a write verb followed by the plans table, and never write a
-- price-named or halala-named identifier followed by an equals sign or a colon
-- and a digit. No function name starts with the subscription prefix. No table
-- name after FROM, JOIN, INTO or UPDATE in a body without public. in front. No
-- standalone word for the clinical table in the code.
--
-- A data-only pg_restore with triggers enabled fails on the invoice numbering
-- (0022) and on the event guard; it needs --disable-triggers.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0024 defines SECURITY DEFINER functions that read memberships, subscriptions, card tokens and the invoice tables, which are under row-level security, with no clinic context. Owned by a role that is neither a superuser nor BYPASSRLS they would see no rows and issue duplicate invoice numbers. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE TABLE subscription_renewals(
  clinic_id text NOT NULL,
  period_start timestamptz NOT NULL,
  invoice_number integer NOT NULL,
  key_prefix text NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT subscription_renewals_pkey PRIMARY KEY (clinic_id, period_start),
  CONSTRAINT subscription_renewals_invoice_number_key UNIQUE (invoice_number),
  CONSTRAINT subscription_renewals_key_prefix_key UNIQUE (key_prefix),
  CONSTRAINT subscription_renewals_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_renewals_invoice_fkey FOREIGN KEY (invoice_number, clinic_id) REFERENCES subscription_invoices(number, clinic_id),
  CONSTRAINT subscription_renewals_key_prefix_check CHECK (key_prefix ~ '^rnw_[0-9a-f]{32}$')
);
ALTER TABLE subscription_renewals ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_renewals FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_renewals FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TABLE payment_webhook_events(
  event_id text NOT NULL,
  type text NOT NULL,
  payment_id text NOT NULL,
  amount_halalas integer NOT NULL,
  occurred_at timestamptz,
  clinic_id text,
  received_at timestamptz NOT NULL,
  last_received_at timestamptz NOT NULL,
  deliveries integer NOT NULL,
  outcome text,
  processed_at timestamptz,
  CONSTRAINT payment_webhook_events_pkey PRIMARY KEY (event_id),
  CONSTRAINT payment_webhook_events_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT payment_webhook_events_event_id_check CHECK (btrim(event_id) <> '' AND length(event_id) <= 200),
  CONSTRAINT payment_webhook_events_type_check CHECK (type IN ('payment.paid', 'payment.failed', 'payment.refunded')),
  CONSTRAINT payment_webhook_events_payment_id_check CHECK (btrim(payment_id) <> '' AND length(payment_id) <= 200),
  CONSTRAINT payment_webhook_events_amount_check CHECK (amount_halalas > 0),
  CONSTRAINT payment_webhook_events_received_check CHECK (last_received_at >= received_at),
  CONSTRAINT payment_webhook_events_deliveries_check CHECK (deliveries >= 1),
  CONSTRAINT payment_webhook_events_outcome_check CHECK (
    outcome IS NULL OR outcome IN ('unmatched', 'ignored', 'confirmed', 'conflict',
      'checkout_paid', 'checkout_declined', 'checkout_not_applied', 'checkout_unknown')),
  CONSTRAINT payment_webhook_events_processed_check CHECK ((outcome IS NULL) = (processed_at IS NULL))
);
ALTER TABLE payment_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_webhook_events FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON payment_webhook_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE FUNCTION public.payments_refuse()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% on % is refused', TG_OP, TG_TABLE_NAME USING ERRCODE = '55000';
END
$$;

CREATE FUNCTION public.webhook_event_guard()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.type IS DISTINCT FROM OLD.type
     OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
     OR NEW.amount_halalas IS DISTINCT FROM OLD.amount_halalas
     OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
     OR NEW.received_at IS DISTINCT FROM OLD.received_at THEN
    RAISE EXCEPTION 'a recorded webhook event cannot be changed' USING ERRCODE = '55000';
  END IF;
  IF NEW.deliveries < OLD.deliveries OR NEW.last_received_at < OLD.last_received_at THEN
    RAISE EXCEPTION 'the delivery count and time of a webhook event only go forward' USING ERRCODE = '55000';
  END IF;
  IF OLD.clinic_id IS NOT NULL AND NEW.clinic_id IS DISTINCT FROM OLD.clinic_id THEN
    RAISE EXCEPTION 'the clinic of a webhook event is fixed once set' USING ERRCODE = '55000';
  END IF;
  IF OLD.processed_at IS NOT NULL
     AND (NEW.outcome IS DISTINCT FROM OLD.outcome OR NEW.processed_at IS DISTINCT FROM OLD.processed_at) THEN
    RAISE EXCEPTION 'the outcome of a webhook event is final' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER subscription_renewals_no_change
  BEFORE UPDATE OR DELETE ON subscription_renewals
  FOR EACH ROW EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER subscription_renewals_no_truncate
  BEFORE TRUNCATE ON subscription_renewals
  FOR EACH STATEMENT EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER payment_webhook_events_guard
  BEFORE UPDATE ON payment_webhook_events
  FOR EACH ROW EXECUTE FUNCTION public.webhook_event_guard();
CREATE TRIGGER payment_webhook_events_no_delete
  BEFORE DELETE ON payment_webhook_events
  FOR EACH ROW EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER payment_webhook_events_no_truncate
  BEFORE TRUNCATE ON payment_webhook_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.payments_refuse();

CREATE FUNCTION public.renewal_due()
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
    AND s.current_period_end <= now()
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
          )
      )
    );
  RETURN v_ids;
END
$$;

CREATE FUNCTION public.renewal_begin(p_clinic_id text)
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
     OR v_sub.current_period_end > now() THEN
    RETURN jsonb_build_object('result', 'not_due');
  END IF;

  SELECT r.* INTO v_renewal
  FROM public.subscription_renewals r
  WHERE r.clinic_id = p_clinic_id AND r.period_start = v_sub.current_period_end;
  IF NOT FOUND THEN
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

  SELECT a.* INTO v_attempt
  FROM public.subscription_invoice_attempts a
  WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id AND a.status = 'pending'
  ORDER BY a.id
  LIMIT 1;
  IF FOUND THEN
    IF v_token IS NULL THEN
      RETURN jsonb_build_object('result', 'no_card', 'invoice_number', v_renewal.invoice_number);
    END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM public.subscription_invoice_attempts a
      WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id AND a.status = 'succeeded'
    ) THEN
      RETURN jsonb_build_object('result', 'settled');
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.subscription_invoice_attempts a
      WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id AND a.status = 'failed'
    ) THEN
      RETURN jsonb_build_object('result', 'already_failed');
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
    VALUES (v_renewal.invoice_number, p_clinic_id, 'card', NULL, v_invoice.total_halalas, 'pending', clock_timestamp())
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

CREATE FUNCTION public.renewal_paid(p_attempt_id bigint, p_payment_id text, p_amount integer)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clinic text;
  v_period timestamptz;
  v_sub public.subscriptions;
  v_attempt public.subscription_invoice_attempts;
  v_invoice public.subscription_invoices;
  v_saved text;
BEGIN
  IF p_attempt_id IS NULL OR p_payment_id IS NULL OR btrim(p_payment_id) = '' THEN
    RAISE EXCEPTION 'a payment needs its attempt and its id' USING ERRCODE = '22023';
  END IF;

  SELECT a.clinic_id, r.period_start INTO v_clinic, v_period
  FROM public.subscription_invoice_attempts a
  JOIN public.subscription_renewals r ON r.invoice_number = a.invoice_number AND r.clinic_id = a.clinic_id
  WHERE a.id = p_attempt_id;
  IF NOT FOUND THEN
    RETURN 'unknown_attempt';
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = v_clinic
  FOR NO KEY UPDATE OF s;

  SELECT a.* INTO v_attempt
  FROM public.subscription_invoice_attempts a
  WHERE a.id = p_attempt_id
  FOR UPDATE OF a;

  SELECT i.* INTO v_invoice
  FROM public.subscription_invoices i
  WHERE i.number = v_attempt.invoice_number AND i.clinic_id = v_attempt.clinic_id
  FOR UPDATE OF i;

  IF v_attempt.status = 'succeeded' THEN
    IF v_attempt.reference IS NOT DISTINCT FROM p_payment_id THEN
      RETURN 'already_paid';
    END IF;
    RETURN 'conflict';
  END IF;
  IF v_attempt.status = 'failed' THEN
    RETURN 'conflict';
  END IF;
  IF p_amount IS DISTINCT FROM v_attempt.amount_halalas THEN
    RETURN 'amount_mismatch';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.subscription_invoice_attempts a
    WHERE a.method = 'card' AND a.reference = p_payment_id AND a.id <> v_attempt.id
  ) THEN
    RETURN 'conflict';
  END IF;

  UPDATE public.subscription_invoice_attempts a
  SET status = 'succeeded', reference = p_payment_id, finished_at = clock_timestamp()
  WHERE a.id = v_attempt.id;

  IF v_invoice.status = 'open'
     AND v_sub.status IN ('active', 'past_due')
     AND v_sub.current_period_end = v_period THEN
    UPDATE public.subscription_invoices i
    SET status = 'paid', paid_at = clock_timestamp()
    WHERE i.number = v_invoice.number;

    v_saved := current_setting('mada.subscription_cause', true);
    PERFORM set_config('mada.subscription_cause', 'payment', true);
    UPDATE public.subscriptions s
    SET status = 'active',
        current_period_start = v_invoice.period_start,
        current_period_end = v_invoice.period_end
    WHERE s.clinic_id = v_clinic;
    PERFORM set_config('mada.subscription_cause', coalesce(v_saved, ''), true);

    RETURN 'renewed';
  END IF;

  RETURN 'not_applied';
END
$$;

CREATE FUNCTION public.renewal_declined(p_attempt_id bigint, p_payment_id text, p_code text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clinic text;
  v_period timestamptz;
  v_sub public.subscriptions;
  v_attempt public.subscription_invoice_attempts;
  v_invoice public.subscription_invoices;
  v_saved text;
BEGIN
  IF p_attempt_id IS NULL OR (p_payment_id IS NOT NULL AND btrim(p_payment_id) = '') THEN
    RAISE EXCEPTION 'a decline needs its attempt, and a payment id that is not blank' USING ERRCODE = '22023';
  END IF;

  SELECT a.clinic_id, r.period_start INTO v_clinic, v_period
  FROM public.subscription_invoice_attempts a
  JOIN public.subscription_renewals r ON r.invoice_number = a.invoice_number AND r.clinic_id = a.clinic_id
  WHERE a.id = p_attempt_id;
  IF NOT FOUND THEN
    RETURN 'unknown_attempt';
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = v_clinic
  FOR NO KEY UPDATE OF s;

  SELECT a.* INTO v_attempt
  FROM public.subscription_invoice_attempts a
  WHERE a.id = p_attempt_id
  FOR UPDATE OF a;

  SELECT i.* INTO v_invoice
  FROM public.subscription_invoices i
  WHERE i.number = v_attempt.invoice_number AND i.clinic_id = v_attempt.clinic_id
  FOR UPDATE OF i;

  IF v_attempt.status = 'failed' THEN
    RETURN 'already';
  END IF;
  IF v_attempt.status = 'succeeded' THEN
    RETURN 'conflict';
  END IF;
  IF p_payment_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.subscription_invoice_attempts a
    WHERE a.method = 'card' AND a.reference = p_payment_id AND a.id <> v_attempt.id
  ) THEN
    RETURN 'conflict';
  END IF;

  UPDATE public.subscription_invoice_attempts a
  SET status = 'failed',
      failure_code = coalesce(nullif(btrim(p_code), ''), 'declined'),
      reference = p_payment_id,
      finished_at = clock_timestamp()
  WHERE a.id = v_attempt.id;

  IF v_sub.status = 'active' AND v_sub.current_period_end = v_period THEN
    v_saved := current_setting('mada.subscription_cause', true);
    PERFORM set_config('mada.subscription_cause', 'payment', true);
    UPDATE public.subscriptions s
    SET status = 'past_due'
    WHERE s.clinic_id = v_clinic;
    PERFORM set_config('mada.subscription_cause', coalesce(v_saved, ''), true);
    RETURN 'past_due';
  END IF;

  RETURN 'declined';
END
$$;

CREATE FUNCTION public.webhook_receive(
  p_event_id text, p_type text, p_payment_id text, p_amount integer, p_occurred_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
  v_event public.payment_webhook_events;
  v_attempt public.subscription_invoice_attempts;
  v_delivery text;
  v_kind text;
  v_clinic text;
  v_outcome text;
BEGIN
  IF p_event_id IS NULL OR btrim(p_event_id) = '' OR length(p_event_id) > 200
     OR p_type IS NULL OR p_type NOT IN ('payment.paid', 'payment.failed', 'payment.refunded')
     OR p_payment_id IS NULL OR btrim(p_payment_id) = '' OR length(p_payment_id) > 200
     OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'a webhook event needs an id, a known type, a payment id and a positive amount' USING ERRCODE = '22023';
  END IF;

  v_now := clock_timestamp();
  INSERT INTO public.payment_webhook_events(event_id, type, payment_id, amount_halalas, occurred_at,
    received_at, last_received_at, deliveries)
  VALUES (p_event_id, p_type, p_payment_id, p_amount, p_occurred_at, v_now, v_now, 1)
  ON CONFLICT (event_id) DO NOTHING
  RETURNING * INTO v_event;

  IF FOUND THEN
    v_delivery := 'new';
  ELSE
    SELECT e.* INTO v_event
    FROM public.payment_webhook_events e
    WHERE e.event_id = p_event_id
    FOR UPDATE OF e;

    UPDATE public.payment_webhook_events e
    SET deliveries = e.deliveries + 1,
        last_received_at = greatest(e.last_received_at, clock_timestamp())
    WHERE e.event_id = p_event_id;

    IF v_event.type <> p_type
       OR v_event.payment_id <> p_payment_id
       OR v_event.amount_halalas <> p_amount THEN
      RETURN jsonb_build_object('delivery', 'mismatch', 'processed', v_event.processed_at IS NOT NULL);
    END IF;
    IF v_event.processed_at IS NOT NULL THEN
      RETURN jsonb_build_object('delivery', 'repeat', 'processed', true, 'outcome', v_event.outcome);
    END IF;
    v_delivery := 'repeat';
  END IF;

  SELECT c.clinic_id INTO v_clinic
  FROM public.subscription_checkouts c
  WHERE c.payment_id = p_payment_id;
  IF FOUND THEN
    v_kind := 'checkout';
  ELSE
    SELECT a.* INTO v_attempt
    FROM public.subscription_invoice_attempts a
    WHERE a.method = 'card' AND a.reference = p_payment_id
      AND EXISTS (
        SELECT 1 FROM public.subscription_renewals r
        WHERE r.invoice_number = a.invoice_number AND r.clinic_id = a.clinic_id
      );
    IF FOUND THEN
      v_kind := 'renewal';
      v_clinic := v_attempt.clinic_id;
    ELSE
      v_kind := 'unknown';
      v_clinic := NULL;
    END IF;
  END IF;

  IF p_type = 'payment.refunded' THEN
    v_outcome := 'ignored';
  ELSIF v_kind = 'unknown' THEN
    v_outcome := 'unmatched';
  ELSIF v_kind = 'renewal' THEN
    IF (p_type = 'payment.paid' AND v_attempt.status = 'succeeded' AND v_attempt.amount_halalas = p_amount)
       OR (p_type = 'payment.failed' AND v_attempt.status = 'failed') THEN
      v_outcome := 'confirmed';
    ELSE
      v_outcome := 'conflict';
    END IF;
  END IF;

  IF v_outcome IS NOT NULL THEN
    UPDATE public.payment_webhook_events e
    SET outcome = v_outcome,
        processed_at = clock_timestamp(),
        clinic_id = coalesce(e.clinic_id, v_clinic)
    WHERE e.event_id = p_event_id;
    RETURN jsonb_build_object('delivery', v_delivery, 'kind', v_kind, 'processed', true, 'outcome', v_outcome);
  END IF;

  IF v_clinic IS NOT NULL THEN
    UPDATE public.payment_webhook_events e
    SET clinic_id = coalesce(e.clinic_id, v_clinic)
    WHERE e.event_id = p_event_id;
  END IF;
  RETURN jsonb_build_object('delivery', v_delivery, 'kind', v_kind, 'processed', false);
END
$$;

CREATE FUNCTION public.webhook_processed(p_event_id text, p_outcome text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_event public.payment_webhook_events;
BEGIN
  IF p_event_id IS NULL OR btrim(p_event_id) = ''
     OR p_outcome IS NULL
     OR p_outcome NOT IN ('checkout_paid', 'checkout_declined', 'checkout_not_applied', 'checkout_unknown') THEN
    RAISE EXCEPTION 'a processed event needs its id and a checkout outcome' USING ERRCODE = '22023';
  END IF;

  SELECT e.* INTO v_event
  FROM public.payment_webhook_events e
  WHERE e.event_id = p_event_id
  FOR UPDATE OF e;
  IF NOT FOUND THEN
    RETURN 'unknown_event';
  END IF;
  IF v_event.processed_at IS NOT NULL THEN
    RETURN 'already';
  END IF;

  UPDATE public.payment_webhook_events e
  SET outcome = p_outcome, processed_at = clock_timestamp()
  WHERE e.event_id = p_event_id;
  RETURN 'recorded';
END
$$;

REVOKE EXECUTE ON FUNCTION public.payments_refuse() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.webhook_event_guard() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.renewal_due() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.renewal_begin(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.renewal_paid(bigint, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.renewal_declined(bigint, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.webhook_receive(text, text, text, integer, timestamptz) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.webhook_processed(text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.renewal_due() TO mada_app;
GRANT EXECUTE ON FUNCTION public.renewal_begin(text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.renewal_paid(bigint, text, integer) TO mada_app;
GRANT EXECUTE ON FUNCTION public.renewal_declined(bigint, text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.webhook_receive(text, text, text, integer, timestamptz) TO mada_app;
GRANT EXECUTE ON FUNCTION public.webhook_processed(text, text) TO mada_app;
