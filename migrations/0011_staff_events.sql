-- Who added, deactivated and reactivated an account (#70, 70a).
--
-- One new table and three replaced functions. No column, grant on another
-- table, or policy of another table changes, and no row is written here.
--
-- staff_events is an append-only record: one row per add, deactivation and
-- reactivation, with the clinic, the account, the kind, the owner who acted
-- and the time. Both the account and the acting owner are members of the
-- event's clinic (the two composite foreign keys). Nothing from before this
-- migration is backfilled: an actor can't be invented.
--
-- Only staff_add, staff_deactivate and staff_reactivate write it, in the same
-- transaction as the change they make, and only when something changed: a
-- refusal, 'taken', 'taken_deactivated' or 'already' writes nothing. The
-- actor is p_actor_id, the account each function has just checked is an
-- active owner of p_clinic_id. The event's time is the change's own clock
-- reading: staff_add's v_at (the account's "createdAt"), and v_now in the
-- other two (deactivated_at, and the revocations). mada_app may only SELECT
-- it, under the clinic's row-level security, so the app can't forge or change
-- the history.
--
-- The three functions are replaced with CREATE OR REPLACE, which keeps their
-- owner and grants. Each restates every attribute of the one it replaces
-- (staff_add and staff_reactivate from 0010, staff_deactivate from 0008),
-- because an omitted one would silently revert, and the only change in each
-- is its two event lines, just before its success RETURN. The bodies carry no
-- comments: a test reads them.
--
-- The functions' owner is the role that runs this migration
-- (DATABASE_OWNER_URL). Under FORCE an owner that is neither a superuser
-- nor BYPASSRLS sees no membership: every add, deactivation and reactivation
-- would be 'forbidden', with nothing to say why. Its event insert would also
-- fail staff_events' WITH CHECK, since the functions run with no clinic
-- context, but the actor check refuses first. The guard below refuses that
-- role, as 0008's and 0010's do.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. staff_events, and staff_add, staff_deactivate and staff_reactivate as this migration replaces them, run as this role and would find no membership under row-level security. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

-- One row per add, deactivation and reactivation. The app role reads its own
-- clinic's rows and writes none.
CREATE TABLE staff_events(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT staff_events_pkey PRIMARY KEY,
  clinic_id text NOT NULL,
  staff_id text NOT NULL,
  kind text NOT NULL,
  actor_id text NOT NULL,
  at timestamptz NOT NULL,
  CONSTRAINT staff_events_membership_fkey FOREIGN KEY (staff_id, clinic_id) REFERENCES memberships(staff_id, clinic_id),
  CONSTRAINT staff_events_actor_fkey FOREIGN KEY (actor_id, clinic_id) REFERENCES memberships(staff_id, clinic_id),
  CONSTRAINT staff_events_kind_check CHECK (kind IN ('added', 'deactivated', 'reactivated'))
);
CREATE INDEX staff_events_staff_id_idx ON staff_events(staff_id, clinic_id);
GRANT SELECT ON staff_events TO mada_app;
ALTER TABLE staff_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_events FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON staff_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

-- 0010's staff_add, plus its 'added' event at v_at, the account's "createdAt".
CREATE OR REPLACE FUNCTION public.staff_add(p_clinic_id text, p_actor_id text, p_staff_id text, p_name text, p_phone text, p_email text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_at text;
  v_constraint text;
BEGIN
  IF p_clinic_id IS NULL OR p_clinic_id = ''
     OR p_actor_id IS NULL OR p_actor_id = ''
     OR p_staff_id IS NULL OR p_staff_id = ''
     OR p_name IS NULL OR p_name = ''
     OR (p_phone IS NULL AND p_email IS NULL) THEN
    RAISE EXCEPTION 'staff_add: invalid argument' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships a
    WHERE a.staff_id = p_actor_id
      AND a.clinic_id = p_clinic_id
      AND a.role = 'owner'
      AND a.deactivated_at IS NULL
  ) THEN
    RETURN 'forbidden';
  END IF;

  v_at := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

  BEGIN
    INSERT INTO public.staff(id, name, phone, email, "createdAt")
    VALUES (p_staff_id, p_name, p_phone, p_email, v_at);

    INSERT INTO public.memberships(staff_id, clinic_id, role, "createdAt")
    VALUES (p_staff_id, p_clinic_id, 'therapist', v_at);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint IN ('staff_phone_key', 'staff_email_key') THEN
      IF EXISTS (
        SELECT 1 FROM public.staff s
        WHERE s.phone = p_phone OR s.email = p_email
      ) AND NOT EXISTS (
        SELECT 1
        FROM public.staff s
        LEFT JOIN public.memberships m
          ON m.staff_id = s.id
         AND m.clinic_id = p_clinic_id
         AND m.role = 'therapist'
         AND m.deactivated_at IS NOT NULL
        WHERE (s.phone = p_phone OR s.email = p_email)
          AND m.staff_id IS NULL
      ) THEN
        RETURN 'taken_deactivated';
      END IF;
      RETURN 'taken';
    END IF;
    RAISE;
  END;

  INSERT INTO public.staff_events(clinic_id, staff_id, kind, actor_id, at)
  VALUES (p_clinic_id, p_staff_id, 'added', p_actor_id, v_at::timestamptz);
  RETURN 'added';
END
$$;

-- 0008's staff_deactivate, plus its 'deactivated' event at v_now, which is
-- also the new deactivated_at.
CREATE OR REPLACE FUNCTION public.staff_deactivate(p_clinic_id text, p_actor_id text, p_staff_id text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
  v_role text;
  v_deactivated_at timestamptz;
BEGIN
  IF p_clinic_id IS NULL OR p_clinic_id = ''
     OR p_actor_id IS NULL OR p_actor_id = ''
     OR p_staff_id IS NULL OR p_staff_id = '' THEN
    RAISE EXCEPTION 'staff_deactivate: invalid argument' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships a
    WHERE a.staff_id = p_actor_id
      AND a.clinic_id = p_clinic_id
      AND a.role = 'owner'
      AND a.deactivated_at IS NULL
  ) THEN
    RETURN 'forbidden';
  END IF;

  SELECT m.role, m.deactivated_at INTO v_role, v_deactivated_at
  FROM public.memberships m
  WHERE m.staff_id = p_staff_id
    AND m.clinic_id = p_clinic_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  IF v_role <> 'therapist' THEN
    RETURN 'not_therapist';
  END IF;

  IF v_deactivated_at IS NOT NULL THEN
    RETURN 'already';
  END IF;

  v_now := clock_timestamp();

  UPDATE public.memberships m
  SET deactivated_at = v_now
  WHERE m.staff_id = p_staff_id
    AND m.clinic_id = p_clinic_id;

  UPDATE public.auth_sessions s
  SET revoked_at = v_now
  WHERE s.staff_id = p_staff_id
    AND s.revoked_at IS NULL;

  INSERT INTO public.staff_events(clinic_id, staff_id, kind, actor_id, at)
  VALUES (p_clinic_id, p_staff_id, 'deactivated', p_actor_id, v_now);
  RETURN 'deactivated';
END
$$;

-- 0010's staff_reactivate, plus its 'reactivated' event at v_now.
CREATE OR REPLACE FUNCTION public.staff_reactivate(p_clinic_id text, p_actor_id text, p_staff_id text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
  v_role text;
  v_deactivated_at timestamptz;
BEGIN
  IF p_clinic_id IS NULL OR p_clinic_id = ''
     OR p_actor_id IS NULL OR p_actor_id = ''
     OR p_staff_id IS NULL OR p_staff_id = '' THEN
    RAISE EXCEPTION 'staff_reactivate: invalid argument' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships a
    WHERE a.staff_id = p_actor_id
      AND a.clinic_id = p_clinic_id
      AND a.role = 'owner'
      AND a.deactivated_at IS NULL
  ) THEN
    RETURN 'forbidden';
  END IF;

  SELECT m.role, m.deactivated_at INTO v_role, v_deactivated_at
  FROM public.memberships m
  WHERE m.staff_id = p_staff_id
    AND m.clinic_id = p_clinic_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  IF v_role <> 'therapist' THEN
    RETURN 'not_therapist';
  END IF;

  IF v_deactivated_at IS NULL THEN
    RETURN 'already';
  END IF;

  v_now := clock_timestamp();

  UPDATE public.auth_sessions s
  SET revoked_at = v_now
  WHERE s.staff_id = p_staff_id
    AND s.revoked_at IS NULL;

  UPDATE public.login_codes c
  SET used_at = v_now
  WHERE c.staff_id = p_staff_id
    AND c.used_at IS NULL;

  UPDATE public.memberships m
  SET deactivated_at = NULL
  WHERE m.staff_id = p_staff_id
    AND m.clinic_id = p_clinic_id;

  INSERT INTO public.staff_events(clinic_id, staff_id, kind, actor_id, at)
  VALUES (p_clinic_id, p_staff_id, 'reactivated', p_actor_id, v_now);
  RETURN 'reactivated';
END
$$;
