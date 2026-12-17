-- The subscription sets the seat limit (#130, 130a).
--
-- One new column on seat_limit_events, two new trigger functions with two
-- triggers, and one replaced function (seat_limit_record). No new table,
-- grant or policy. Applied migrations 0001 to 0018 are not edited.
--
-- The contract (D1 to D5 of the spec):
--
--  D1. The subscription is the only writer of clinics.seat_limit. A BEFORE
--      UPDATE row trigger on clinics, clinics_seat_limit_guard, fires only
--      when seat_limit changes. Its function, seat_limit_guard(), reads the
--      clinic's subscriptions.seats (a missing row reads NULL) and raises
--      55000 unless it equals the new seat_limit. It binds the superuser and
--      the owner too: seat_limit can only take the value of its
--      subscription's seats. An UPDATE that keeps seat_limit (a same-value or
--      name-only change) doesn't fire it. The owner role can still DISABLE
--      TRIGGER; that is out of scope, as it is for 0018.
--
--  D2. A change of seats moves the limit in the same statement. An AFTER row
--      trigger on subscriptions, subscriptions_seat_limit (INSERT or UPDATE
--      OF seats), runs subscription_seat_limit(), which sets
--      clinics.seat_limit to NEW.seats. It runs inside the writer's
--      statement, so a failure on either side aborts both. This function is
--      SECURITY INVOKER, so a writer needs UPDATE on clinics as well as on
--      subscriptions. mada_app has no UPDATE on clinics: a later app-side
--      writer (#138, #141) needs a SECURITY DEFINER function, with a fixed
--      search_path, that does the subscription write.
--
--  D3. A clinic INSERT is the one other entry, and it agrees by construction:
--      0018's clinics_subscription_created copies the new clinic's seat_limit
--      into its default subscription. If a later migration replaces that
--      default with a different number of seats (a trial, #134), the INSERT
--      branch of D2 moves seat_limit to match.
--
--  D4. seat_limit_events gains source: where a change came from. Values:
--      owner, payment, scheduled_job, founder (the subscription causes of
--      0018), plus migration, clinic_created and direct. Existing rows are
--      labelled: actor '0012_seat_limit.sql' is migration; otherwise a row
--      with no old limit is clinic_created; every other row is direct, a
--      change written straight to clinics before this migration. The column
--      is NOT NULL with no default. seat_limit_record() is replaced (CREATE
--      OR REPLACE) with three changes only: source is added to the INSERT
--      column list, clock_timestamp() gains a trailing comma, and one value
--      line is added. An INSERT's source is clinic_created; an UPDATE's source
--      is the transaction's mada.subscription_cause. With no cause the event
--      insert fails 23502 and the change is refused. That is fail-closed, and
--      reachable only with the guard disabled. actor is unchanged:
--      mada.seat_limit_by, else the session user.
--
--  D5. Reconcile 0018's drift: seats follow the live limit. A clinic whose
--      seats differ from its seat_limit (from a --seat-limit run of
--      scripts/founder.mjs between 0018 and this migration) gets its seats set
--      to the seat_limit, the enforced value. The reconcile runs before the
--      triggers exist (0012's order). It writes one subscription_events row
--      per drifted clinic with cause migration, and no seat_limit_events row.
--      It saves the current mada.subscription_cause, sets migration, and
--      restores the saved value (or the empty string) afterwards, because all
--      migrations share one startup transaction (lib/server/db.ts) and a
--      transaction-local setting would otherwise reach the migrations after
--      it. This migration sets no other mada.* setting, and no function-level
--      SET of one (a non-superuser owner can't attach one on PG 15+).
--
-- By hand in psql: changing seats needs the 0018 cause and a reason in the
-- same transaction,
--   SELECT set_config('mada.subscription_cause', 'founder', true);
--   UPDATE subscriptions SET seats = <n>, reason = '<why>' WHERE clinic_id = '<id>';
-- and moves seat_limit with it. A direct change of seat_limit, with or without
-- a cause, fails 55000 (SQLSTATE 55000, object_not_in_prerequisite_state).
-- scripts/founder.mjs does exactly this with --seats, --reason and --by; its
-- old --seat-limit option is gone, and so is the usage that 0012's header
-- describes for it. A later migration that changes limits must change
-- subscriptions.seats (with a cause), never clinics.seat_limit.
--
-- D6. Locks. staff_add, staff_reactivate and staff_deactivate are not
-- replaced. The sync's UPDATE takes the clinic row's FOR NO KEY UPDATE lock,
-- which conflicts with the lock staff_add and staff_reactivate take (0013), so
-- they take turns with a seats change. Every subscription writer locks the
-- subscription row first, then the clinic row; staff_* lock only the clinic,
-- so there is no lock cycle. The founder mode locks its subscription row
-- first (FOR NO KEY UPDATE OF s).
--
-- D11. The 0018 note about locking the plan row (a retire racing a subscribe)
-- is not settled here: nothing in this change sets plan_code or plan_version.
-- It stays with #138 and #143.
--
-- Privileges: both new functions are plpgsql, VOLATILE, SECURITY INVOKER,
-- with SET search_path = public, pg_temp and no mada.* entry, and EXECUTE
-- revoked from PUBLIC. No grant, policy or table is added.
--
-- Traps in tests/plans-no-price.test.ts (it scans this file, comments
-- included): never write a write verb followed by the plans table, and never
-- write a price-named or halala-named identifier followed by an equals sign
-- or a colon and a digit.
--
-- This migration runs as the role that owns the tables (DATABASE_OWNER_URL).
-- The source backfill and the reconcile read and write tables under FORCE
-- row-level security with no clinic context, so an owner that is neither a
-- superuser nor BYPASSRLS would see no rows or fail the WITH CHECK. The guard
-- below refuses that role, as 0018's does.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0019 backfills seat_limit_events and reconciles subscriptions, which are under row-level security with no clinic context, and the seat-limit triggers would fail the same way for the founder. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

ALTER TABLE seat_limit_events ADD COLUMN source text;
UPDATE seat_limit_events SET source = CASE
  WHEN actor = '0012_seat_limit.sql' THEN 'migration'
  WHEN old_limit IS NULL THEN 'clinic_created'
  ELSE 'direct' END;
ALTER TABLE seat_limit_events ALTER COLUMN source SET NOT NULL;
ALTER TABLE seat_limit_events ADD CONSTRAINT seat_limit_events_source_check
  CHECK (source IN ('owner','payment','scheduled_job','founder','migration','clinic_created','direct'));

DO $$
DECLARE saved text := current_setting('mada.subscription_cause', true);
BEGIN
  PERFORM set_config('mada.subscription_cause', 'migration', true);
  UPDATE public.subscriptions s SET seats = c.seat_limit FROM public.clinics c
  WHERE c.id = s.clinic_id AND s.seats IS DISTINCT FROM c.seat_limit;
  PERFORM set_config('mada.subscription_cause', coalesce(saved, ''), true);
END
$$;

CREATE OR REPLACE FUNCTION public.seat_limit_record()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.seat_limit_events(clinic_id, old_limit, new_limit, actor, db_role, at, source)
  VALUES (
    NEW.id,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.seat_limit END,
    NEW.seat_limit,
    coalesce(nullif(current_setting('mada.seat_limit_by', true), ''), session_user::text),
    session_user::text,
    clock_timestamp(),
    CASE WHEN TG_OP = 'INSERT' THEN 'clinic_created' ELSE nullif(current_setting('mada.subscription_cause', true), '') END
  );
  RETURN NULL;
END
$$;

CREATE FUNCTION public.subscription_seat_limit()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.clinics c SET seat_limit = NEW.seats
  WHERE c.id = NEW.clinic_id AND c.seat_limit IS DISTINCT FROM NEW.seats;
  RETURN NULL;
END
$$;

CREATE FUNCTION public.seat_limit_guard()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_seats integer;
BEGIN
  SELECT s.seats INTO v_seats FROM public.subscriptions s WHERE s.clinic_id = NEW.id;
  IF v_seats IS DISTINCT FROM NEW.seat_limit THEN
    RAISE EXCEPTION 'clinics.seat_limit follows the subscription''s seats; change subscriptions.seats instead' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

REVOKE EXECUTE ON FUNCTION public.subscription_seat_limit() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.seat_limit_guard() FROM PUBLIC;

CREATE TRIGGER subscriptions_seat_limit
  AFTER INSERT OR UPDATE OF seats ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.subscription_seat_limit();
CREATE TRIGGER clinics_seat_limit_guard
  BEFORE UPDATE ON clinics
  FOR EACH ROW WHEN (OLD.seat_limit IS DISTINCT FROM NEW.seat_limit)
  EXECUTE FUNCTION public.seat_limit_guard();
