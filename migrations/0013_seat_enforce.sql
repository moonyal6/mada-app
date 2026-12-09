-- Adding or reactivating a therapist respects the seat limit (#110, 110a).
--
-- Two replaced functions, staff_add and staff_reactivate. No table, column,
-- index, trigger, grant, revoke or policy changes, no row is written here,
-- and staff_deactivate is not restated: it stays 0011's.
--
-- What is enforced: a clinic can't pass its seat_limit (0012) through the
-- app. Each of the two functions reads the clinic's limit, counts its seats,
-- and returns 'seat_limit_reached' when used >= limit, before it writes
-- anything: no staff, memberships or staff_events row, no session revoked,
-- no login code retired. A missing limit (NULL) refuses too: NULL >= n is not
-- true, so without that test it would admit. The column is NOT NULL, so this
-- is a guard, not a state the app can reach.
--
-- The order of answers. staff_add: 22023 for an invalid argument,
-- 'forbidden', 'seat_limit_reached', then 'taken' or 'taken_deactivated'.
-- staff_reactivate: 22023, 'forbidden', 'not_found', 'not_therapist',
-- 'already', 'seat_limit_reached'. A caller who is not an active owner of the
-- clinic never takes the lock. At the limit an add hears about the limit
-- whatever the phone or email, and no row is attempted. Reactivating an
-- active account takes no seat, so it stays 'already'.
--
-- A seat is what 0012 says: an active membership of the clinic, a memberships
-- row with deactivated_at NULL, owners included. A deactivated membership
-- doesn't count, and neither does the same account's membership in another
-- clinic.
--
-- The lock. The statement that reads seat_limit locks the clinic's clinics
-- row FOR NO KEY UPDATE, and the count is the next statement, so two calls
-- for one clinic take turns and can't both take the last seat. The second
-- caller waits for the first one's transaction to end and then counts, so it
-- sees the first one's row if that committed and not if it rolled back.
-- FOR NO KEY UPDATE conflicts with itself and with the FOR UPDATE that
-- scripts/founder.mjs takes to change the limit, but not with the
-- FOR KEY SHARE that an insert into a table referencing clinics(id) takes:
-- patients, sessions and the rest of a clinic's work aren't blocked, and
-- neither is another clinic. FOR UPDATE would queue every add behind each
-- open transaction of the clinic. The lock is held until the caller's
-- transaction ends.
--
-- This holds under READ COMMITTED only, where the count's snapshot is taken
-- after the lock is granted. The app calls each function as one autocommit
-- statement on the pool, which is its own READ COMMITTED transaction. Inside
-- a REPEATABLE READ transaction the snapshot would come first, and two calls
-- sent together could both get past the limit.
--
-- Nobody is deactivated by the limit. Lowering seat_limit below the seats in
-- use changes no membership and signs no one out: it only refuses adds and
-- reactivations until used is below the limit. staff_deactivate takes no
-- clinic lock, and frees a seat for the next call as soon as it commits.
-- scripts/founder.mjs's add-owner is not checked against the limit and takes
-- no lock on the clinic's row, so it can put a clinic over its limit.
--
-- The two functions are replaced with CREATE OR REPLACE, which keeps their
-- owner and grants. Each restates every attribute of 0011's, because an
-- omitted one would silently revert, and the only change in each is its two
-- DECLARE lines and its seat block: after the actor check in staff_add, after
-- the 'already' check in staff_reactivate. The bodies carry no comments: a
-- test reads them.
--
-- The functions' owner is the role that runs this migration
-- (DATABASE_OWNER_URL). Under FORCE an owner that is neither a superuser
-- nor BYPASSRLS sees no membership: every add and reactivation would be
-- 'forbidden', with nothing to say why, and the seat count would be 0. The
-- guard below refuses that role, as 0008's, 0010's, 0011's and 0012's do.
--
-- Known risk, not guarded: FOR NO KEY UPDATE needs the UPDATE privilege on
-- clinics for the functions' owner. The role that runs the migrations created
-- clinics and owns it, so it holds. If the functions' owner (kept by CREATE
-- OR REPLACE) has no UPDATE privilege on clinics, the guard still passes and
-- every add and reactivation by an owner fails with 42501 (a 500, nothing
-- written).

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. staff_add and staff_reactivate, as this migration replaces them, run as this role and would find no membership under row-level security. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

-- 0011's staff_add, plus the seat check after the actor check.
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
  v_limit integer;
  v_used integer;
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

  SELECT c.seat_limit INTO v_limit
  FROM public.clinics c
  WHERE c.id = p_clinic_id
  FOR NO KEY UPDATE;

  SELECT count(*)::int INTO v_used
  FROM public.memberships m
  WHERE m.clinic_id = p_clinic_id
    AND m.deactivated_at IS NULL;

  IF v_limit IS NULL OR v_used >= v_limit THEN
    RETURN 'seat_limit_reached';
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

-- 0011's staff_reactivate, plus the seat check after the 'already' check.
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
  v_limit integer;
  v_used integer;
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

  SELECT c.seat_limit INTO v_limit
  FROM public.clinics c
  WHERE c.id = p_clinic_id
  FOR NO KEY UPDATE;

  SELECT count(*)::int INTO v_used
  FROM public.memberships m
  WHERE m.clinic_id = p_clinic_id
    AND m.deactivated_at IS NULL;

  IF v_limit IS NULL OR v_used >= v_limit THEN
    RETURN 'seat_limit_reached';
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
