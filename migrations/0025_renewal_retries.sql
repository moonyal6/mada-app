-- Renewal retries (#140, 140a).
--
-- The database half of retrying a failed renewal charge. Two new functions and two
-- replaced ones. No table, column, grant, policy or trigger changes, and nothing
-- else calls the new behaviour yet (140b and 140c wire payment and the page).
--
-- billing_now() is the single clock for every decision and attempt time that this
-- file adds or changes. It is the database's now(). It is plpgsql, STABLE,
-- SECURITY INVOKER, with search_path = public, pg_temp, and nobody but the owner
-- role may execute or replace it. Tests replace it in their own database copy.
-- renewal_window(start, at) is the retry window of a moment: 0 before 24 hours
-- after the renewal date, 1 before 72, 2 before 168, 3 before 336, else 4. It is
-- STRICT, so a NULL argument gives NULL. It is owner-only as well.
--
-- Replaced writers. renewal_due and renewal_begin are 0024's text, replaced in
-- place with the same signature and attributes. What changes:
--   1. The not-due and due tests use public.billing_now() in place of now().
--   2. A pending attempt counts only when it is a charge attempt. A hosted attempt
--      is one for which a checkout row names its reference; any other attempt is
--      a charge attempt.
--   3. renewal_due also lists a clinic whose retry is due, and renewal_begin
--      starts that retry where 0024 answered already_failed.
--   4. A new attempt starts at public.billing_now() in place of clock_timestamp().
-- The renewal row keeps created_at = now(), as in 0024.
--
-- A retry is due when the renewal invoice is open with no succeeded attempt and no
-- pending charge, at least one charge attempt failed, the window of billing_now()
-- is 1, 2 or 3 and is later than the window of every charge attempt, and no hosted
-- attempt started in the last 15 minutes is pending. It is a new pending card
-- attempt for the invoice total under the key prefix, a dash and its id. A clinic
-- with no saved card gets no_card and no change. Retries run only while the status
-- is active or past_due, so a read_only clinic gets none. The window of 4 and
-- later is never retried.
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
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0025 defines SECURITY DEFINER functions that read memberships, subscriptions, card tokens and the invoice tables, which are under row-level security, with no clinic context. Owned by a role that is neither a superuser nor BYPASSRLS they would see no rows and issue duplicate invoice numbers. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE FUNCTION public.billing_now()
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN RETURN now(); END
$$;

CREATE FUNCTION public.renewal_window(p_start timestamptz, p_at timestamptz)
RETURNS integer
LANGUAGE sql
STABLE
STRICT
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_at < p_start + make_interval(hours => 24) THEN 0
    WHEN p_at < p_start + make_interval(hours => 72) THEN 1
    WHEN p_at < p_start + make_interval(hours => 168) THEN 2
    WHEN p_at < p_start + make_interval(hours => 336) THEN 3
    ELSE 4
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
              AND NOT EXISTS (
                SELECT 1 FROM public.subscription_checkouts c
                WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
              )
          )
          AND EXISTS (
            SELECT 1 FROM public.subscription_invoice_attempts a
            WHERE a.invoice_number = i.number AND a.clinic_id = i.clinic_id AND a.status = 'failed'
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
      WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id AND a.status = 'succeeded'
    ) THEN
      RETURN jsonb_build_object('result', 'settled');
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.subscription_invoice_attempts a
      WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id AND a.status = 'failed'
        AND NOT EXISTS (
          SELECT 1 FROM public.subscription_checkouts c
          WHERE c.payment_id = a.reference AND c.clinic_id = a.clinic_id
        )
    ) THEN
      v_window := public.renewal_window(v_renewal.period_start, public.billing_now());
      SELECT max(public.renewal_window(v_renewal.period_start, a.started_at)) INTO v_last
      FROM public.subscription_invoice_attempts a
      WHERE a.invoice_number = v_renewal.invoice_number AND a.clinic_id = p_clinic_id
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

REVOKE EXECUTE ON FUNCTION public.billing_now() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.renewal_window(timestamptz, timestamptz) FROM PUBLIC;
