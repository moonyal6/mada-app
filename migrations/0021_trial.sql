-- A new clinic starts on a 30-day trial (#134, 134a).
--
-- Two functions are replaced with CREATE OR REPLACE, which keeps each one's
-- owner and ACL (the REVOKE from PUBLIC in 0018 stays). Every attribute is
-- written out again, including SET search_path = public, pg_temp. No table,
-- column, grant, policy, trigger or row changes, and no row is read or
-- written here, so there is no guard block and the file applies under a
-- BYPASSRLS role that isn't a superuser.
--
-- D1. subscription_create_default() gives a new clinic a trialing
--     subscription: 3 seats whatever seat_limit says, no plan, starting now
--     and ending at 00:00 Riyadh 30 days after the creation date. The Riyadh
--     creation day is day 1; the last day is creation date + 29; day 31
--     starts at the end instant. 0019's subscriptions_seat_limit then moves
--     clinics.seat_limit to 3, so a new clinic has two seat_limit_events rows.
-- D2. No plan on the trial row. Contract for #144: a feature gate treats
--     trialing as the Clinic tier.
-- D4. One trial per clinic. subscription_guard() refuses any change that moves
--     a row into trialing from another status, except cause founder (with the
--     reason it already needs). A trialing to trialing change is not blocked.
-- D5. Contract for #138: payment moves trialing, or read_only, to active; the
--     guard only blocks entering trialing, so nothing here stands in its way.
-- Contract for #137: the owner's banner line has no link yet; the billing
-- link is added there.
-- D6. Existing clinics keep their rows. The subscription job (#133) already
--     turns an ended trial read_only.

CREATE OR REPLACE FUNCTION public.subscription_guard()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cause text;
  v_active boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW IS NOT DISTINCT FROM OLD THEN
      RETURN NEW;
    END IF;
    IF NEW.clinic_id IS DISTINCT FROM OLD.clinic_id THEN
      RAISE EXCEPTION 'a subscription cannot move to another clinic' USING ERRCODE = '55000';
    END IF;
  END IF;

  v_cause := nullif(current_setting('mada.subscription_cause', true), '');
  IF v_cause IS NULL OR v_cause NOT IN ('owner','payment','scheduled_job','founder','migration','clinic_created') THEN
    RAISE EXCEPTION 'a subscription change needs a known mada.subscription_cause' USING ERRCODE = '22023';
  END IF;

  IF v_cause = 'founder' AND NEW.reason IS NULL THEN
    RAISE EXCEPTION 'a founder change needs a reason' USING ERRCODE = '22023';
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.status = 'trialing' AND OLD.status <> 'trialing'
     AND v_cause <> 'founder' THEN
    RAISE EXCEPTION 'a clinic gets one trial: only its creation starts one' USING ERRCODE = '55000';
  END IF;

  IF NEW.plan_code IS NOT NULL AND NEW.plan_version IS NOT NULL
     AND (TG_OP = 'INSERT'
          OR NEW.plan_code IS DISTINCT FROM OLD.plan_code
          OR NEW.plan_version IS DISTINCT FROM OLD.plan_version) THEN
    SELECT p.active INTO v_active
    FROM public.plans p
    WHERE p.code = NEW.plan_code AND p.version = NEW.plan_version;
    IF v_active IS NOT TRUE THEN
      RAISE EXCEPTION 'plan % version % is missing or not active', NEW.plan_code, NEW.plan_version
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END
$$;

CREATE OR REPLACE FUNCTION public.subscription_create_default()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  saved text := current_setting('mada.subscription_cause', true);
BEGIN
  PERFORM set_config('mada.subscription_cause', 'clinic_created', true);
  INSERT INTO public.subscriptions(clinic_id, status, plan_code, plan_version, seats,
    price_per_seat_override_halalas, current_period_start, current_period_end, reason)
  VALUES (NEW.id, 'trialing', NULL, NULL, 3, NULL, now(),
    ((now() AT TIME ZONE 'Asia/Riyadh')::date + 30)::timestamp AT TIME ZONE 'Asia/Riyadh', NULL);
  PERFORM set_config('mada.subscription_cause', coalesce(saved, ''), true);
  RETURN NULL;
END
$$;
