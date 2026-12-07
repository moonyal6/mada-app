-- A seat limit per clinic (#109, 109a).
--
-- One new column, clinics.seat_limit, one new table, seat_limit_events, and
-- one trigger function with two triggers. No grant, policy or function of
-- another table changes.
--
-- seat_limit is the most seats a clinic may use. Only the role that owns the
-- tables can write it: the app role keeps SELECT only on clinics. The
-- supported writer is scripts/founder.mjs (--clinic-id --seat-limit --by).
-- Nothing enforces it yet (#110).
--
-- A seat is an active membership of the clinic: a memberships row with
-- deactivated_at NULL, owners included. A deactivated membership doesn't
-- count, and neither does the same account's membership in another clinic.
--
-- A new clinic gets the column default, 5. Each clinic that exists when this
-- runs starts at the larger of 5 and its active memberships, so none starts
-- over its limit.
--
-- seat_limit_events is an append-only record of every value a clinic's
-- seat_limit has taken: the clinic, the old limit (NULL for a new clinic),
-- the new one, who (actor, and the database role as db_role) and when. A
-- trigger on clinics writes it on every INSERT and on every UPDATE that
-- changes seat_limit, whatever made the change: the founder script, psql or
-- a later writer. actor is the transaction's mada.seat_limit_by when it is
-- set (the founder script sets it from --by), otherwise the database role.
-- The values set here are recorded by an explicit insert, one row per clinic
-- with actor '0012_seat_limit.sql', because the triggers are created after
-- them. This migration sets no mada.seat_limit_by: every migration runs in
-- one startup transaction, and a transaction-local setting would reach the
-- migrations after it. The app role has no privilege on seat_limit_events,
-- may not execute the trigger function, and has only SELECT on clinics.
--
-- This migration runs as the role that owns the tables (DATABASE_OWNER_URL).
-- The backfill counts memberships, which are under FORCE row-level security,
-- so an owner that is neither a superuser nor BYPASSRLS would count none and
-- start every clinic at 5, with nothing to say why. Its event insert would
-- also fail seat_limit_events' WITH CHECK, since no clinic context is set.
-- The guard below refuses that role, as 0008's, 0010's and 0011's do.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0012 starts each clinic''s seat_limit from its active memberships, and under row-level security this role would count none; seat_limit_record would also fail to write seat_limit_events. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE TABLE seat_limit_events(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT seat_limit_events_pkey PRIMARY KEY,
  clinic_id text NOT NULL,
  old_limit integer,
  new_limit integer NOT NULL,
  actor text NOT NULL,
  db_role text NOT NULL,
  at timestamptz NOT NULL,
  CONSTRAINT seat_limit_events_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id)
);
ALTER TABLE seat_limit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE seat_limit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON seat_limit_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

ALTER TABLE clinics ADD COLUMN seat_limit integer;
UPDATE clinics c SET seat_limit = greatest(5, (
  SELECT count(*)::int FROM memberships m
  WHERE m.clinic_id = c.id AND m.deactivated_at IS NULL
));
ALTER TABLE clinics ALTER COLUMN seat_limit SET NOT NULL;
ALTER TABLE clinics ALTER COLUMN seat_limit SET DEFAULT 5;
ALTER TABLE clinics ADD CONSTRAINT clinics_seat_limit_check CHECK (seat_limit >= 0);

INSERT INTO seat_limit_events(clinic_id, old_limit, new_limit, actor, db_role, at)
SELECT c.id, NULL, c.seat_limit, '0012_seat_limit.sql', session_user, clock_timestamp()
FROM clinics c
ORDER BY c.id;

CREATE FUNCTION public.seat_limit_record()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.seat_limit_events(clinic_id, old_limit, new_limit, actor, db_role, at)
  VALUES (
    NEW.id,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.seat_limit END,
    NEW.seat_limit,
    coalesce(nullif(current_setting('mada.seat_limit_by', true), ''), session_user::text),
    session_user::text,
    clock_timestamp()
  );
  RETURN NULL;
END
$$;

REVOKE EXECUTE ON FUNCTION public.seat_limit_record() FROM PUBLIC;

CREATE TRIGGER clinics_seat_limit_inserted
  AFTER INSERT ON clinics
  FOR EACH ROW EXECUTE FUNCTION public.seat_limit_record();
CREATE TRIGGER clinics_seat_limit_changed
  AFTER UPDATE OF seat_limit ON clinics
  FOR EACH ROW WHEN (OLD.seat_limit IS DISTINCT FROM NEW.seat_limit)
  EXECUTE FUNCTION public.seat_limit_record();
