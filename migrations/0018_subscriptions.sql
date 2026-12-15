-- Every clinic has a subscription (#129, 129a).
--
-- Two new tables, subscriptions and subscription_events, four trigger
-- functions with seven triggers, and one grant. No existing table, column,
-- grant, policy or function changes. A trigger is added on clinics.
--
-- subscriptions holds one row per clinic, the current subscription: status
-- (trialing, comped, active, past_due, read_only, cancelled), the plan
-- version (plan_code, plan_version), seats, an optional price override per
-- seat in whole halalas, the current period (start, optional end) and a
-- reason for a hand-made change. clinic_id is the primary key, so a second
-- current subscription can't exist. Past states live in subscription_events,
-- which keeps the whole old row and the whole new row as jsonb, the cause,
-- the database role (db_role) and the time. Nothing reads or acts on the
-- status yet.
--
-- The plan is optional. plan_code and plan_version are both set or both NULL.
-- active and past_due need a plan; comped, trialing, read_only and cancelled
-- don't. The backfill and the new-clinic default leave it NULL, because this
-- migration writes no plan row (#128 keeps prices out of migrations). A row
-- with plan_code 'enterprise' must have a price override (a CHECK, so it
-- holds for every later writer).
--
-- Only active plan versions: on INSERT with a plan, or on an UPDATE that
-- changes (plan_code, plan_version), the referenced version must exist and be
-- active, else 55000. The check runs only when both columns are set; a
-- half-set pair is left to subscriptions_plan_pair_check (23514). An UPDATE
-- that keeps its plan is allowed even if that version was retired since,
-- because a renewal keeps its version (0017). Known gaps, for #130 and #138:
-- a clinic that stays on a retired version and later goes from cancelled back
-- to active keeps that version; and the guard reads the plan's active flag
-- without a lock, while a retire takes a lock that doesn't conflict with the
-- foreign key's, so a concurrent retire and subscribe can attach a
-- just-retired version. A writer that subscribes should lock the plan row
-- FOR SHARE in its transaction.
--
-- Every write declares its cause. The writer runs
--   set_config('mada.subscription_cause', '<cause>', true)
-- in its transaction. Causes: owner, payment,
-- scheduled_job, founder, migration, clinic_created. A missing or empty
-- setting (after its first use in a session, current_setting returns '', not
-- NULL), or an unknown value, fails with 22023. With cause founder the row's
-- reason must not be NULL (22023); a blank reason fails
-- subscriptions_reason_check. An UPDATE that changes nothing needs no cause
-- and writes no event. A change made by hand in psql therefore needs
--   SELECT set_config('mada.subscription_cause', 'founder', true);
-- and a reason, in the same transaction.
--
-- History is written by an AFTER trigger, so every change is recorded
-- whatever made it. subscription_events refuses UPDATE, DELETE and TRUNCATE;
-- subscriptions refuses DELETE, TRUNCATE and a change of clinic_id (55000),
-- so "every clinic has one" can't be undone by hand. The owner role can still
-- DISABLE TRIGGER; that is out of scope, as it is for plans_frozen.
--
-- A clinic created after this runs gets a comped subscription (seats = its
-- seat_limit, no plan, no end) from clinics_subscription_created. Its
-- function saves the current cause, sets clinic_created with set_config
-- (transaction-local), inserts the row, which fires the guard and the event
-- trigger, and then restores the saved cause (or '' if none). The cause
-- therefore doesn't leak into the rest of the transaction. A function-level
-- SET can't be used: a non-superuser owner can't attach one for a custom
-- setting on PG 15+ (42501). #134
-- replaces this function with the trial. Existing clinics are backfilled the
-- same way, with one event each, cause migration, written by an explicit
-- INSERT because the triggers are created after it. This migration sets no
-- mada.* setting: every migration runs in one startup transaction, and a
-- transaction-local setting would reach the migrations after it.
--
-- Drift: seats is not kept in sync with clinics.seat_limit. If the founder
-- runs --seat-limit before #130 lands, the two differ. #130 makes the
-- subscription the writer and must reconcile them. Seats may be 0, as
-- seat_limit may; the plan's minimum and maximum seats aren't checked here.
--
-- Privileges: both tables have ENABLE and FORCE row-level security and one
-- clinic_isolation policy. The app role gets SELECT on subscriptions and
-- nothing on subscription_events (#137 can grant it). Every new function is
-- plpgsql, VOLATILE, SECURITY INVOKER, with a fixed search_path and EXECUTE
-- revoked from PUBLIC.
--
-- A data-only pg_restore with triggers enabled fails: first 22023 from
-- subscriptions_guard (no cause set), or 23505 on subscriptions_pkey if a
-- cause is set, because clinics_subscription_created has already inserted a
-- row per clinic. A data-only restore needs --disable-triggers.
--
-- Traps in tests/plans-no-price.test.ts (it scans this file, comments
-- included): never write a write verb followed by the plans table, and never
-- write a price-named or halala-named identifier followed by an equals sign
-- or a colon and a digit. Reading the plans table is fine; use > 0 and IS NULL.
--
-- This migration runs as the role that owns the tables (DATABASE_OWNER_URL).
-- The backfill reads and writes tables under FORCE row-level security with no
-- clinic context, so an owner that is neither a superuser nor BYPASSRLS would
-- fail the WITH CHECK, and later the clinic trigger would fail for the
-- founder. The guard below refuses that role, as 0012's does.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0018 backfills subscriptions and subscription_events, which are under row-level security with no clinic context, and clinics_subscription_created would fail the same way for the founder. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE TABLE subscriptions(
  clinic_id text NOT NULL,
  status text NOT NULL,
  plan_code text,
  plan_version integer,
  seats integer NOT NULL,
  price_per_seat_override_halalas integer,
  current_period_start timestamptz NOT NULL,
  current_period_end timestamptz,
  reason text,
  CONSTRAINT subscriptions_pkey PRIMARY KEY (clinic_id),
  CONSTRAINT subscriptions_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscriptions_plan_fkey FOREIGN KEY (plan_code, plan_version) REFERENCES plans(code, version),
  CONSTRAINT subscriptions_status_check CHECK (status IN ('trialing','comped','active','past_due','read_only','cancelled')),
  CONSTRAINT subscriptions_plan_pair_check CHECK ((plan_code IS NULL) = (plan_version IS NULL)),
  CONSTRAINT subscriptions_paid_plan_check CHECK (status NOT IN ('active','past_due') OR plan_code IS NOT NULL),
  CONSTRAINT subscriptions_seats_check CHECK (seats >= 0),
  CONSTRAINT subscriptions_price_override_check CHECK (price_per_seat_override_halalas IS NULL OR price_per_seat_override_halalas > 0),
  CONSTRAINT subscriptions_enterprise_price_check CHECK (plan_code IS DISTINCT FROM 'enterprise' OR price_per_seat_override_halalas IS NOT NULL),
  CONSTRAINT subscriptions_period_check CHECK (current_period_end IS NULL OR current_period_end > current_period_start),
  CONSTRAINT subscriptions_reason_check CHECK (reason IS NULL OR btrim(reason) <> '')
);
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscriptions FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));
GRANT SELECT ON subscriptions TO mada_app;

CREATE TABLE subscription_events(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT subscription_events_pkey PRIMARY KEY,
  clinic_id text NOT NULL,
  cause text NOT NULL,
  old_values jsonb,
  new_values jsonb NOT NULL,
  db_role text NOT NULL,
  at timestamptz NOT NULL,
  CONSTRAINT subscription_events_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_events_cause_check CHECK (cause IN ('owner','payment','scheduled_job','founder','migration','clinic_created'))
);
ALTER TABLE subscription_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_events FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

-- Backfill: one comped subscription per existing clinic, and its event.
INSERT INTO subscriptions(clinic_id, status, plan_code, plan_version, seats,
  price_per_seat_override_halalas, current_period_start, current_period_end, reason)
SELECT c.id, 'comped', NULL, NULL, c.seat_limit, NULL, now(), NULL, NULL
FROM clinics c;

INSERT INTO subscription_events(clinic_id, cause, old_values, new_values, db_role, at)
SELECT s.clinic_id, 'migration', NULL, to_jsonb(s), session_user, clock_timestamp()
FROM subscriptions s
ORDER BY s.clinic_id;

CREATE FUNCTION public.subscription_refuse()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% on % is refused', TG_OP, TG_TABLE_NAME USING ERRCODE = '55000';
END
$$;

CREATE FUNCTION public.subscription_guard()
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

CREATE FUNCTION public.subscription_record()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NULL;
  END IF;
  INSERT INTO public.subscription_events(clinic_id, cause, old_values, new_values, db_role, at)
  VALUES (
    NEW.clinic_id,
    nullif(current_setting('mada.subscription_cause', true), ''),
    CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END,
    to_jsonb(NEW),
    session_user::text,
    clock_timestamp()
  );
  RETURN NULL;
END
$$;

CREATE FUNCTION public.subscription_create_default()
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
  VALUES (NEW.id, 'comped', NULL, NULL, NEW.seat_limit, NULL, now(), NULL, NULL);
  PERFORM set_config('mada.subscription_cause', coalesce(saved, ''), true);
  RETURN NULL;
END
$$;

REVOKE EXECUTE ON FUNCTION public.subscription_refuse() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.subscription_guard() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.subscription_record() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.subscription_create_default() FROM PUBLIC;

CREATE TRIGGER subscriptions_guard
  BEFORE INSERT OR UPDATE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.subscription_guard();
CREATE TRIGGER subscriptions_record
  AFTER INSERT OR UPDATE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.subscription_record();
CREATE TRIGGER subscriptions_no_delete
  BEFORE DELETE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.subscription_refuse();
CREATE TRIGGER subscriptions_no_truncate
  BEFORE TRUNCATE ON subscriptions
  FOR EACH STATEMENT EXECUTE FUNCTION public.subscription_refuse();
CREATE TRIGGER subscription_events_no_change
  BEFORE UPDATE OR DELETE ON subscription_events
  FOR EACH ROW EXECUTE FUNCTION public.subscription_refuse();
CREATE TRIGGER subscription_events_no_truncate
  BEFORE TRUNCATE ON subscription_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.subscription_refuse();
CREATE TRIGGER clinics_subscription_created
  AFTER INSERT ON clinics
  FOR EACH ROW EXECUTE FUNCTION public.subscription_create_default();
