-- Plan changes (#141, 141a).
--
-- The database half of changing seats or plan from the billing page: scheduled
-- changes (applied at renewal, undoable until then), the proration rule, and
-- the answer that tells the app whether a change is now or later. One new
-- table, three helpers, four SECURITY DEFINER writers, and one replaced
-- function (renewal_begin). The paid immediate change is 141b (0028); nothing
-- calls the new functions yet (141c wires the routes and the page).
--
-- Table. subscription_changes is one row per owner request and is immutable:
-- no row is ever updated, and the state of a schedule is worked out from the
-- latest rows. kind is immediate, scheduled or undo. An undo has no target; a
-- scheduled or immediate change has a target plan version and seat count; an
-- immediate change also names the invoice that its payment settles (unique, and
-- tied to the clinic by subscription_changes_invoice_fkey). The from columns
-- are the subscription's own plan version and seats when the request was made.
-- Both plan references are composite keys on the plans table, so a row cannot
-- name a version that does not exist. ENABLE and FORCE row-level security, with
-- one clinic_isolation policy FOR ALL with USING and WITH CHECK. No identity
-- but the key, no default, and no grant to mada_app: only the writers below
-- reach the table. The two triggers run payments_refuse (0024), which raises
-- 55000 on UPDATE, DELETE and TRUNCATE.
--
-- Helpers. billing_days(from, end) counts the Riyadh calendar days from the
-- date of from through the day before end, both included, so today counts as a
-- whole day. proration_halalas(delta, days, period_days) is the rule of the
-- spec: delta times days over period_days, rounded up to the next halala, using
-- bigint integer division; it raises 22023 unless delta and period_days are
-- positive and days is between 1 and period_days. The result is never 0 and
-- never more than delta. plan_change_scheduled(clinic) answers the id of the
-- clinic's live scheduled change, or NULL. A schedule is live when the latest
-- scheduled or undo row for the current period end is a scheduled one, the
-- subscription still has the plan version and seats it was made from, there is
-- no price override, the period has not been renewed yet, and the target is
-- either the subscription's own version or an active version. All three are
-- SECURITY INVOKER, with search_path = public, pg_temp, and nobody but the
-- owner role may execute them.
--
-- Writers. plan_change_begin answers what a requested change would be and
-- writes nothing. plan_change_schedule runs begin and, when it answers
-- schedule, stores one scheduled row. plan_change_undo stores one undo row
-- while a live schedule exists. plan_change_state answers what the page shows
-- and takes no lock. All four are SECURITY DEFINER, plpgsql, VOLATILE, owned by
-- the owner role, with search_path = public, pg_temp as their only setting, and
-- every table in their bodies is written public.name. EXECUTE is revoked from
-- PUBLIC and granted to mada_app. Each takes the time of its decisions once
-- from billing_now(); created_at is now(), as in 0024.
--
-- A change is allowed only to the active owner of a clinic whose subscription is
-- active, on Individual or Clinic with no price override, while the current
-- period runs and its renewal has not started. It is immediate, after a prorated
-- payment, when it adds seats and raises the monthly amount; otherwise it is
-- scheduled for the renewal date. Answers of plan_change_begin: forbidden,
-- not_allowed, invalid_plan, seats_out_of_range, no_change, existing, ready,
-- schedule. Answers of plan_change_schedule: scheduled, or whatever begin
-- answered when that was not schedule. Answers of plan_change_undo:
-- forbidden, not_allowed, nothing_scheduled, undone.
--
-- renewal_begin is 0025's text, replaced in place with the same signature,
-- attributes and grant. What changes: when it creates the renewal row, it looks
-- for a live schedule, and if there is one it bills the target plan and seats,
-- and moves the subscription to them right after the renewal row is written.
-- That run has cause payment, so 0019's seat trigger moves the clinic's limit
-- with source payment. Nobody is deactivated: the staff functions of 0013 keep
-- refusing adds and reactivations until enough accounts are deactivated.
--
-- Lock order, the same in every writer: the subscription row (FOR NO KEY
-- UPDATE), then the target plan row (FOR SHARE), then the invoice tables, then
-- the clinic row through 0019's trigger. In renewal_begin the subscription is
-- updated after the renewal row is inserted. plan_change_state takes no lock.
--
-- Cause. renewal_begin sets mada.subscription_cause to payment around the one
-- statement that moves the subscription: save the current value, set_config
-- with a transaction-local flag, restore it. It is never a function-level
-- setting of a custom mada.* name, which a non-superuser owner can't create.
--
-- Traps in tests that scan this file or the function bodies. Comments are
-- allowed in the file but none are allowed inside a function body. No exception
-- handler in any body: a failure is a RAISE with an error code, or an early
-- return. Every table in a body is written public.name. No function name starts
-- with the subscription prefix. The plans scan (PL8) reads this file too,
-- comments included, so no write verb is followed by the plans table and no
-- price-named or halala-named identifier is followed by an equals sign or a
-- colon and a digit. No standalone word for the clinical table anywhere.
--
-- The DO guard below is 0024's: the definer functions read memberships,
-- subscriptions, plans and the invoice tables under FORCE row-level security
-- with no clinic context, so the owner must be a superuser or BYPASSRLS.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0027 defines SECURITY DEFINER functions that read memberships, subscriptions, card tokens and the invoice tables, which are under row-level security, with no clinic context. Owned by a role that is neither a superuser nor BYPASSRLS they would see no rows and issue duplicate invoice numbers. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE TABLE subscription_changes(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT subscription_changes_pkey PRIMARY KEY,
  clinic_id text NOT NULL,
  kind text NOT NULL,
  period_end timestamptz NOT NULL,
  from_plan_code text NOT NULL,
  from_plan_version integer NOT NULL,
  from_seats integer NOT NULL,
  to_plan_code text,
  to_plan_version integer,
  to_seats integer,
  invoice_number integer,
  requested_by text NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT subscription_changes_invoice_number_key UNIQUE (invoice_number),
  CONSTRAINT subscription_changes_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_changes_from_plan_fkey FOREIGN KEY (from_plan_code, from_plan_version) REFERENCES plans(code, version),
  CONSTRAINT subscription_changes_to_plan_fkey FOREIGN KEY (to_plan_code, to_plan_version) REFERENCES plans(code, version),
  CONSTRAINT subscription_changes_invoice_fkey FOREIGN KEY (invoice_number, clinic_id) REFERENCES subscription_invoices(number, clinic_id),
  CONSTRAINT subscription_changes_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES staff(id),
  CONSTRAINT subscription_changes_kind_check CHECK (kind IN ('immediate', 'scheduled', 'undo')),
  CONSTRAINT subscription_changes_seats_check CHECK (from_seats >= 0 AND (to_seats IS NULL OR to_seats > 0)),
  CONSTRAINT subscription_changes_shape_check CHECK (
    (kind = 'undo') = (to_plan_code IS NULL)
    AND (to_plan_code IS NULL) = (to_plan_version IS NULL)
    AND (to_plan_code IS NULL) = (to_seats IS NULL)
    AND (kind = 'immediate') = (invoice_number IS NOT NULL))
);
ALTER TABLE subscription_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_changes FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TRIGGER subscription_changes_no_change
  BEFORE UPDATE OR DELETE ON subscription_changes
  FOR EACH ROW EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER subscription_changes_no_truncate
  BEFORE TRUNCATE ON subscription_changes
  FOR EACH STATEMENT EXECUTE FUNCTION public.payments_refuse();

CREATE FUNCTION public.billing_days(p_from timestamptz, p_end timestamptz)
RETURNS integer
LANGUAGE sql
STABLE
STRICT
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  SELECT (((p_end - interval '1 microsecond') AT TIME ZONE 'Asia/Riyadh')::date - (p_from AT TIME ZONE 'Asia/Riyadh')::date) + 1
$$;

CREATE FUNCTION public.proration_halalas(p_delta bigint, p_days integer, p_period_days integer)
RETURNS bigint
LANGUAGE plpgsql
IMMUTABLE
STRICT
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_delta <= 0 OR p_period_days <= 0 OR p_days < 1 OR p_days > p_period_days THEN
    RAISE EXCEPTION 'a proration needs a positive amount and a day count within the period' USING ERRCODE = '22023';
  END IF;
  RETURN (p_delta * p_days + p_period_days - 1) / p_period_days;
END
$$;

CREATE FUNCTION public.plan_change_scheduled(p_clinic_id text)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sub public.subscriptions;
  v_row public.subscription_changes;
  v_active boolean;
BEGIN
  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id;
  IF NOT FOUND
     OR v_sub.current_period_end IS NULL
     OR v_sub.price_per_seat_override_halalas IS NOT NULL THEN
    RETURN NULL;
  END IF;

  SELECT c.* INTO v_row
  FROM public.subscription_changes c
  WHERE c.clinic_id = p_clinic_id AND c.kind IN ('scheduled', 'undo') AND c.period_end = v_sub.current_period_end
  ORDER BY c.id DESC
  LIMIT 1;
  IF NOT FOUND OR v_row.kind <> 'scheduled' THEN
    RETURN NULL;
  END IF;

  IF v_row.from_plan_code IS DISTINCT FROM v_sub.plan_code
     OR v_row.from_plan_version IS DISTINCT FROM v_sub.plan_version
     OR v_row.from_seats IS DISTINCT FROM v_sub.seats THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.subscription_renewals r
    WHERE r.clinic_id = p_clinic_id AND r.period_start = v_sub.current_period_end
  ) THEN
    RETURN NULL;
  END IF;

  IF v_row.to_plan_code = v_sub.plan_code AND v_row.to_plan_version = v_sub.plan_version THEN
    RETURN v_row.id;
  END IF;

  SELECT p.active INTO v_active
  FROM public.plans p
  WHERE p.code = v_row.to_plan_code AND p.version = v_row.to_plan_version;
  IF v_active IS TRUE THEN
    RETURN v_row.id;
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION public.plan_change_begin(p_clinic_id text, p_actor_id text, p_plan_code text, p_seats integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
  v_cur public.plans;
  v_plan public.plans;
  v_u0 bigint;
  v_u1 bigint;
  v_new bigint;
  v_delta bigint;
  v_d integer;
  v_days integer;
  v_amount bigint;
  v_found text;
  v_url text;
  v_desc text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = ''
     OR p_plan_code IS NULL OR btrim(p_plan_code) = ''
     OR p_seats IS NULL THEN
    RAISE EXCEPTION 'a plan change needs a clinic, an actor, a plan and a seat count' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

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
  IF NOT FOUND
     OR v_sub.status <> 'active'
     OR v_sub.plan_code IS NULL
     OR v_sub.plan_code NOT IN ('individual', 'clinic')
     OR v_sub.price_per_seat_override_halalas IS NOT NULL
     OR v_sub.current_period_start IS NULL
     OR v_sub.current_period_end IS NULL
     OR v_sub.current_period_start > t
     OR v_sub.current_period_end <= t
     OR EXISTS (
       SELECT 1 FROM public.subscription_renewals r
       WHERE r.clinic_id = p_clinic_id AND r.period_start = v_sub.current_period_end
     ) THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;

  IF p_plan_code = v_sub.plan_code THEN
    SELECT p.* INTO v_plan
    FROM public.plans p
    WHERE p.code = v_sub.plan_code AND p.version = v_sub.plan_version
    FOR SHARE OF p;
  ELSE
    SELECT p.* INTO v_plan
    FROM public.plans p
    WHERE p.code = p_plan_code AND p.active AND p.public
    ORDER BY p.version DESC
    LIMIT 1
    FOR SHARE OF p;
  END IF;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'invalid_plan');
  END IF;

  IF p_seats < v_plan.min_seats OR p_seats > v_plan.max_seats THEN
    RETURN jsonb_build_object('result', 'seats_out_of_range', 'min', v_plan.min_seats, 'max', v_plan.max_seats);
  END IF;

  IF v_plan.code = v_sub.plan_code AND p_seats = v_sub.seats THEN
    RETURN jsonb_build_object('result', 'no_change');
  END IF;

  SELECT p.* INTO v_cur
  FROM public.plans p
  WHERE p.code = v_sub.plan_code AND p.version = v_sub.plan_version;

  v_u0 := v_cur.price_per_seat_halalas;
  v_u1 := v_plan.price_per_seat_halalas;
  v_new := v_u1 * p_seats;
  IF v_new > 2147483647 THEN
    RAISE EXCEPTION 'the amount does not fit an integer' USING ERRCODE = '22003';
  END IF;
  v_delta := v_new - v_u0 * v_sub.seats;

  IF p_seats > v_sub.seats AND v_delta > 0 THEN
    v_d := public.billing_days(t, v_sub.current_period_end);
    v_days := public.billing_days(v_sub.current_period_start, v_sub.current_period_end);
    v_amount := public.proration_halalas(v_delta, v_d, v_days);

    SELECT k.payment_id, k.redirect_url INTO v_found, v_url
    FROM public.subscription_changes c
    JOIN public.subscription_checkouts k
      ON k.invoice_number = c.invoice_number AND k.clinic_id = c.clinic_id
    JOIN public.subscription_invoice_attempts a
      ON a.method = 'card' AND a.reference = k.payment_id AND a.clinic_id = c.clinic_id
         AND a.invoice_number = c.invoice_number
    JOIN public.subscription_invoices i
      ON i.number = c.invoice_number AND i.clinic_id = c.clinic_id
    WHERE c.clinic_id = p_clinic_id
      AND c.kind = 'immediate'
      AND a.status = 'pending'
      AND i.status = 'open'
      AND c.from_plan_code = v_sub.plan_code
      AND c.from_plan_version = v_sub.plan_version
      AND c.from_seats = v_sub.seats
      AND c.to_plan_code = v_plan.code
      AND c.to_plan_version = v_plan.version
      AND c.to_seats = p_seats
      AND c.period_end = v_sub.current_period_end
      AND i.total_halalas = v_amount
      AND a.started_at > t - interval '15 minutes'
    ORDER BY a.started_at DESC, k.payment_id DESC
    LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object('result', 'existing', 'payment_id', v_found, 'redirect_url', v_url);
    END IF;

    IF v_plan.code = v_sub.plan_code THEN
      v_desc := 'مقاعد إضافية حتى نهاية الفترة الحالية: ' || v_plan.name_ar;
    ELSE
      v_desc := 'الانتقال إلى ' || v_plan.name_ar || ' حتى نهاية الفترة الحالية، بعد خصم ما تبقى من ' || v_cur.name_ar;
    END IF;

    RETURN jsonb_build_object(
      'result', 'ready',
      'plan_version', v_plan.version,
      'amount_halalas', v_amount,
      'description', v_desc,
      'days_left', v_d,
      'period_days', v_days
    );
  END IF;

  RETURN jsonb_build_object('result', 'schedule', 'plan_version', v_plan.version, 'period_end', v_sub.current_period_end);
END
$$;

CREATE FUNCTION public.plan_change_schedule(p_clinic_id text, p_actor_id text, p_plan_code text, p_seats integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_begin jsonb;
  v_sub public.subscriptions;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = ''
     OR p_plan_code IS NULL OR btrim(p_plan_code) = ''
     OR p_seats IS NULL THEN
    RAISE EXCEPTION 'a plan change needs a clinic, an actor, a plan and a seat count' USING ERRCODE = '22023';
  END IF;

  v_begin := public.plan_change_begin(p_clinic_id, p_actor_id, p_plan_code, p_seats);
  IF v_begin->>'result' <> 'schedule' THEN
    RETURN v_begin;
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id;

  INSERT INTO public.subscription_changes(clinic_id, kind, period_end, from_plan_code, from_plan_version,
    from_seats, to_plan_code, to_plan_version, to_seats, invoice_number, requested_by, created_at)
  VALUES (p_clinic_id, 'scheduled', v_sub.current_period_end, v_sub.plan_code, v_sub.plan_version,
    v_sub.seats, p_plan_code, (v_begin->>'plan_version')::integer, p_seats, NULL, p_actor_id, now());

  RETURN jsonb_build_object('result', 'scheduled', 'period_end', v_sub.current_period_end);
END
$$;

CREATE FUNCTION public.plan_change_undo(p_clinic_id text, p_actor_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
  v_id bigint;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'an undo needs a clinic and an actor' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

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
  IF NOT FOUND
     OR v_sub.status <> 'active'
     OR v_sub.plan_code IS NULL
     OR v_sub.plan_code NOT IN ('individual', 'clinic')
     OR v_sub.price_per_seat_override_halalas IS NOT NULL
     OR v_sub.current_period_start IS NULL
     OR v_sub.current_period_end IS NULL
     OR v_sub.current_period_start > t
     OR v_sub.current_period_end <= t
     OR EXISTS (
       SELECT 1 FROM public.subscription_renewals r
       WHERE r.clinic_id = p_clinic_id AND r.period_start = v_sub.current_period_end
     ) THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;

  v_id := public.plan_change_scheduled(p_clinic_id);
  IF v_id IS NULL THEN
    RETURN jsonb_build_object('result', 'nothing_scheduled');
  END IF;

  INSERT INTO public.subscription_changes(clinic_id, kind, period_end, from_plan_code, from_plan_version,
    from_seats, to_plan_code, to_plan_version, to_seats, invoice_number, requested_by, created_at)
  VALUES (p_clinic_id, 'undo', v_sub.current_period_end, v_sub.plan_code, v_sub.plan_version,
    v_sub.seats, NULL, NULL, NULL, NULL, p_actor_id, now());

  RETURN jsonb_build_object('result', 'undone');
END
$$;

CREATE FUNCTION public.plan_change_state(p_clinic_id text, p_actor_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
  v_id bigint;
  v_row public.subscription_changes;
  v_target public.plans;
  v_options jsonb;
  v_scheduled jsonb;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'a plan change state needs a clinic and an actor' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.staff_id = p_actor_id AND m.clinic_id = p_clinic_id
      AND m.role = 'owner' AND m.deactivated_at IS NULL
  ) THEN
    RETURN jsonb_build_object('result', 'forbidden');
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id;
  IF NOT FOUND
     OR v_sub.status <> 'active'
     OR v_sub.plan_code IS NULL
     OR v_sub.plan_code NOT IN ('individual', 'clinic')
     OR v_sub.price_per_seat_override_halalas IS NOT NULL
     OR v_sub.current_period_start IS NULL
     OR v_sub.current_period_end IS NULL
     OR v_sub.current_period_start > t
     OR v_sub.current_period_end <= t
     OR EXISTS (
       SELECT 1 FROM public.subscription_renewals r
       WHERE r.clinic_id = p_clinic_id AND r.period_start = v_sub.current_period_end
     ) THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;

  SELECT jsonb_build_array(jsonb_build_object(
      'code', p.code, 'version', p.version, 'name_ar', p.name_ar,
      'price_per_seat_halalas', p.price_per_seat_halalas,
      'min_seats', p.min_seats, 'max_seats', p.max_seats, 'current', true))
    || coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'code', o.code, 'version', o.version, 'name_ar', o.name_ar,
          'price_per_seat_halalas', o.price_per_seat_halalas,
          'min_seats', o.min_seats, 'max_seats', o.max_seats, 'current', false)
        ORDER BY o.min_seats, o.code)
      FROM (
        SELECT DISTINCT ON (q.code) q.*
        FROM public.plans q
        WHERE q.active AND q.public AND q.code <> v_sub.plan_code
        ORDER BY q.code, q.version DESC
      ) o
    ), '[]'::jsonb)
  INTO v_options
  FROM public.plans p
  WHERE p.code = v_sub.plan_code AND p.version = v_sub.plan_version;

  v_id := public.plan_change_scheduled(p_clinic_id);
  IF v_id IS NULL THEN
    v_scheduled := 'null'::jsonb;
  ELSE
    SELECT c.* INTO v_row
    FROM public.subscription_changes c
    WHERE c.id = v_id;
    SELECT p.* INTO v_target
    FROM public.plans p
    WHERE p.code = v_row.to_plan_code AND p.version = v_row.to_plan_version;
    v_scheduled := jsonb_build_object(
      'plan_code', v_target.code,
      'plan_version', v_target.version,
      'name_ar', v_target.name_ar,
      'seats', v_row.to_seats,
      'price_per_seat_halalas', v_target.price_per_seat_halalas
    );
  END IF;

  RETURN jsonb_build_object(
    'result', 'ok',
    'seats', v_sub.seats,
    'period_end', v_sub.current_period_end,
    'days_left', public.billing_days(t, v_sub.current_period_end),
    'period_days', public.billing_days(v_sub.current_period_start, v_sub.current_period_end),
    'options', v_options,
    'scheduled', v_scheduled
  );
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

REVOKE EXECUTE ON FUNCTION public.billing_days(timestamptz, timestamptz) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.proration_halalas(bigint, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.plan_change_scheduled(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.plan_change_begin(text, text, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.plan_change_schedule(text, text, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.plan_change_undo(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.plan_change_state(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.renewal_begin(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.plan_change_begin(text, text, text, integer) TO mada_app;
GRANT EXECUTE ON FUNCTION public.plan_change_schedule(text, text, text, integer) TO mada_app;
GRANT EXECUTE ON FUNCTION public.plan_change_undo(text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.plan_change_state(text, text) TO mada_app;
