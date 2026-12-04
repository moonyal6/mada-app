-- The owner reactivates a therapist (#69, 69a).
--
-- One new function and one replaced one. No table, column, index, sequence,
-- grant on a table, or policy changes, and no row is written here.
--
-- staff_reactivate brings back a deactivated therapist of the clinic: the
-- same account, with its history. In one transaction, with one clock
-- reading, it revokes every session the account still has, retires its
-- unused login codes, and then clears deactivated_at. A session row left
-- behind by a sign-in that raced the deactivation is revoked with the rest.
-- Reactivating an active account is 'already' and changes nothing. Like
-- 0008's functions it runs as its owner (SECURITY DEFINER) with search_path
-- pinned and every table schema-qualified, first checks that the actor is an
-- active owner of that clinic, and only mada_app may call it.
--
-- staff_add is replaced so that a same-clinic re-add of a deactivated
-- therapist's phone or email answers 'taken_deactivated' instead of 'taken':
-- only when at least one account holds the identifier and every such account
-- is a deactivated therapist of the caller's clinic. Any other conflict,
-- another clinic's account included, active or not, is still 'taken'. A
-- deactivated account keeps its phone and email (#69 Q1 = A). CREATE OR
-- REPLACE keeps its owner and grants; it restates every attribute of 0008's,
-- because an omitted one would silently revert, and the only change is in the
-- unique_violation handler. The bodies carry no comments: a test reads them.
--
-- The functions' owner is the role that runs this migration
-- (DATABASE_OWNER_URL). Under FORCE an owner that is neither a superuser
-- nor BYPASSRLS sees no membership: every reactivation would be 'forbidden'
-- and every add 'forbidden', with nothing to say why. The guard below refuses
-- that role, as 0004's to 0008's do.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. staff_reactivate, and staff_add as this migration replaces it, run as this role and would find no membership under row-level security. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

-- 0008's staff_add: 'taken_deactivated' when every account holding the phone
-- or email is a deactivated therapist of p_clinic_id, so the owner is told
-- to reactivate it; otherwise 'taken', as before. A re-add never reactivates.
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

  RETURN 'added';
END
$$;

-- Reactivate a therapist of p_clinic_id, as p_actor_id: 'reactivated';
-- 'forbidden' unless the actor is an active owner of that clinic;
-- 'not_found' when the account has no membership in that clinic;
-- 'not_therapist' for an owner; 'already' when it is active, and then
-- nothing changes. One clock reading revokes every open session of the
-- account and retires its unused login codes, then deactivated_at is
-- cleared. Bad arguments: 22023, with no argument in the message.
CREATE FUNCTION public.staff_reactivate(p_clinic_id text, p_actor_id text, p_staff_id text)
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

  RETURN 'reactivated';
END
$$;

-- A new function is executable by PUBLIC until that is revoked. staff_add
-- keeps 0008's grants through CREATE OR REPLACE.
REVOKE EXECUTE ON FUNCTION public.staff_reactivate(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.staff_reactivate(text, text, text) TO mada_app;
