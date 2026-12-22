-- Report allowance ledger (#144, 144a).
--
-- The database half of the monthly report allowance: an active, paid clinic on
-- a plan with a per-seat allowance may generate that many reports per seat in
-- each billing period. One new table, one helper, three SECURITY DEFINER
-- functions and one trigger function. Nothing calls them yet (144b wires the
-- report route and the billing page).
--
-- Table. report_generations is one row per attempt to generate a report. A row
-- starts reserved, with an expiry 15 minutes after billing_now(), and is
-- settled once, to counted or released, with the settle time. A settled row
-- never changes again and no row is ever deleted. ENABLE and FORCE row-level
-- security, with one clinic_isolation policy FOR ALL with USING and WITH CHECK.
-- No grant to mada_app: only the functions below reach the table.
--
-- Guard. report_generation_guard runs before UPDATE and raises 55000 unless
-- the row was reserved, the new status is counted or released with a settle
-- time, and no other column changed. payments_refuse (0024) raises 55000 on
-- DELETE and TRUNCATE.
--
-- Helper. report_allowance_of(clinic, at) answers the allowance and the start
-- of the period that contains the moment. The allowance is the plan's value
-- per seat times the seats, and only for the status active, past_due or
-- cancelled with a plan, a period end and a value. Every other case answers
-- NULL for both: unlimited. SECURITY INVOKER, owner-only.
--
-- Contract. report_reserve answers unlimited, used_up or reserved with the new
-- id. A row counts when it is counted, or reserved and not yet expired, in the
-- same clinic and period. report_settle answers settled, already or unknown,
-- takes no lock and also settles an expired reservation. report_allowance_state
-- answers limited false, or limited true with used (counted rows only) and
-- allowed.
--
-- Lock order. report_reserve alone takes pg_advisory_xact_lock(5, hash of the
-- clinic). Classes 1 to 3 belong to 0005, 0008 and 0022; class 4 key 0 is the
-- renewals pass. Time is public.billing_now(), read once per call.
--
-- Each app function checks its arguments first (22023 for a blank or NULL
-- one), then that the clinic is the one in app.clinic_id (42501).

CREATE TABLE report_generations(
  id bigint GENERATED ALWAYS AS IDENTITY,
  clinic_id text NOT NULL,
  kind text NOT NULL,
  period_start timestamptz NOT NULL,
  status text NOT NULL,
  reserved_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  settled_at timestamptz,
  CONSTRAINT report_generations_pkey PRIMARY KEY (id),
  CONSTRAINT report_generations_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT report_generations_kind_check CHECK (kind IN ('session_report')),
  CONSTRAINT report_generations_status_check CHECK (status IN ('reserved','counted','released')),
  CONSTRAINT report_generations_expiry_check CHECK (expires_at > reserved_at),
  CONSTRAINT report_generations_settled_check CHECK ((status = 'reserved') = (settled_at IS NULL))
);

CREATE INDEX report_generations_period_idx ON report_generations(clinic_id, period_start);

ALTER TABLE report_generations ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_generations FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON report_generations FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE FUNCTION public.report_generation_guard()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF OLD.status <> 'reserved'
     OR NEW.status NOT IN ('counted', 'released')
     OR NEW.settled_at IS NULL
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.clinic_id IS DISTINCT FROM OLD.clinic_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.period_start IS DISTINCT FROM OLD.period_start
     OR NEW.reserved_at IS DISTINCT FROM OLD.reserved_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'a report generation can only be settled once' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER report_generations_guard BEFORE UPDATE ON report_generations
  FOR EACH ROW EXECUTE FUNCTION public.report_generation_guard();
CREATE TRIGGER report_generations_no_delete BEFORE DELETE ON report_generations
  FOR EACH ROW EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER report_generations_no_truncate BEFORE TRUNCATE ON report_generations
  FOR EACH STATEMENT EXECUTE FUNCTION public.payments_refuse();

CREATE FUNCTION public.report_allowance_of(p_clinic_id text, p_at timestamptz)
RETURNS TABLE(allowed integer, period_start timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_status text;
  v_seats integer;
  v_start timestamptz;
  v_end timestamptz;
  v_allow integer;
BEGIN
  SELECT s.status, s.seats, s.current_period_start, s.current_period_end, p.report_allowance_per_seat
    INTO v_status, v_seats, v_start, v_end, v_allow
    FROM public.subscriptions s
    LEFT JOIN public.plans p ON (p.code, p.version) = (s.plan_code, s.plan_version)
   WHERE s.clinic_id = p_clinic_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no subscription for this clinic' USING ERRCODE = '55000';
  END IF;
  IF v_status IN ('active', 'past_due', 'cancelled') AND v_allow IS NOT NULL AND v_end IS NOT NULL THEN
    RETURN QUERY SELECT v_allow * v_seats,
      CASE WHEN p_at < v_end THEN v_start ELSE v_end END;
  ELSE
    RETURN QUERY SELECT NULL::integer, NULL::timestamptz;
  END IF;
END
$$;

CREATE FUNCTION public.report_reserve(p_clinic_id text, p_kind text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_allowed integer;
  v_period timestamptz;
  v_n integer;
  v_id bigint;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = '' OR p_kind IS NULL OR btrim(p_kind) = '' THEN
    RAISE EXCEPTION 'clinic and kind are required' USING ERRCODE = '22023';
  END IF;
  IF p_clinic_id IS DISTINCT FROM nullif(current_setting('app.clinic_id', true), '') THEN
    RAISE EXCEPTION 'not this clinic' USING ERRCODE = '42501';
  END IF;
  IF p_kind NOT IN ('session_report') THEN
    RAISE EXCEPTION 'unknown kind' USING ERRCODE = '22023';
  END IF;
  t := public.billing_now();
  PERFORM pg_advisory_xact_lock(5, hashtext(p_clinic_id));
  SELECT a.allowed, a.period_start INTO v_allowed, v_period
    FROM public.report_allowance_of(p_clinic_id, t) a;
  IF v_allowed IS NULL THEN
    RETURN jsonb_build_object('answer', 'unlimited');
  END IF;
  SELECT count(*) INTO v_n
    FROM public.report_generations g
   WHERE g.clinic_id = p_clinic_id
     AND g.period_start = v_period
     AND (g.status = 'counted' OR (g.status = 'reserved' AND g.expires_at > t));
  IF v_n >= v_allowed THEN
    RETURN jsonb_build_object('answer', 'used_up');
  END IF;
  INSERT INTO public.report_generations(clinic_id, kind, period_start, status, reserved_at, expires_at, settled_at)
  VALUES (p_clinic_id, p_kind, v_period, 'reserved', t, t + interval '15 minutes', NULL)
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('answer', 'reserved', 'id', v_id);
END
$$;

CREATE FUNCTION public.report_settle(p_clinic_id text, p_id bigint, p_outcome text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = '' OR p_id IS NULL OR p_outcome IS NULL OR btrim(p_outcome) = '' THEN
    RAISE EXCEPTION 'clinic, id and outcome are required' USING ERRCODE = '22023';
  END IF;
  IF p_clinic_id IS DISTINCT FROM nullif(current_setting('app.clinic_id', true), '') THEN
    RAISE EXCEPTION 'not this clinic' USING ERRCODE = '42501';
  END IF;
  IF p_outcome NOT IN ('counted', 'released') THEN
    RAISE EXCEPTION 'unknown outcome' USING ERRCODE = '22023';
  END IF;
  t := public.billing_now();
  UPDATE public.report_generations g
     SET status = p_outcome, settled_at = t
   WHERE g.id = p_id AND g.clinic_id = p_clinic_id AND g.status = 'reserved';
  IF FOUND THEN
    RETURN 'settled';
  END IF;
  PERFORM 1 FROM public.report_generations g WHERE g.id = p_id AND g.clinic_id = p_clinic_id;
  IF FOUND THEN
    RETURN 'already';
  END IF;
  RETURN 'unknown';
END
$$;

CREATE FUNCTION public.report_allowance_state(p_clinic_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_allowed integer;
  v_period timestamptz;
  v_used integer;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = '' THEN
    RAISE EXCEPTION 'clinic is required' USING ERRCODE = '22023';
  END IF;
  IF p_clinic_id IS DISTINCT FROM nullif(current_setting('app.clinic_id', true), '') THEN
    RAISE EXCEPTION 'not this clinic' USING ERRCODE = '42501';
  END IF;
  t := public.billing_now();
  SELECT a.allowed, a.period_start INTO v_allowed, v_period
    FROM public.report_allowance_of(p_clinic_id, t) a;
  IF v_allowed IS NULL THEN
    RETURN jsonb_build_object('limited', false);
  END IF;
  SELECT count(*) INTO v_used
    FROM public.report_generations g
   WHERE g.clinic_id = p_clinic_id AND g.period_start = v_period AND g.status = 'counted';
  RETURN jsonb_build_object('limited', true, 'used', v_used, 'allowed', v_allowed);
END
$$;

REVOKE EXECUTE ON FUNCTION public.report_generation_guard() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.report_allowance_of(text, timestamptz) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.report_reserve(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.report_settle(text, bigint, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.report_allowance_state(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.report_reserve(text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.report_settle(text, bigint, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.report_allowance_state(text) TO mada_app;
