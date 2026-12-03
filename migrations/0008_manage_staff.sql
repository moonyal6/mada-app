-- The owner adds and deactivates therapists (#49, 49a).
--
-- One column, two new functions, and five replaced ones.
--
-- `memberships.deactivated_at` is when the account's membership in that
-- clinic was deactivated. NULL means active. Nullable with no default, so
-- every existing account stays active; no index. Nothing is ever deleted:
-- the account, its membership, its sessions and its clinical work all stay.
--
-- The owner's two writes are functions: staff_add (a new therapist account
-- and its membership) and staff_deactivate (sets deactivated_at and revokes
-- every open session of the account, with one clock reading). Each runs as
-- its owner (SECURITY DEFINER) with search_path pinned and every table
-- schema-qualified, like 0004's to 0006's, and first checks that the actor
-- is an active owner of that clinic. Only mada_app may call them. The app
-- role gets no new table, column or sequence grant, and no policy changes.
--
-- The five functions that join memberships to sign someone in are replaced
-- so each ignores a deactivated membership: sign_in_lookup, login_code_issue,
-- login_code_check, auth_session_create and auth_session_lookup. CREATE OR
-- REPLACE keeps their owner and grants. Each restates every attribute of the
-- original, because an omitted one would silently revert, and the only
-- change in each is `deactivated_at IS NULL` on its memberships join or
-- check. A deactivated account is therefore signed out on its next request
-- and can't sign in again. The bodies carry no comments: a test reads them.
--
-- The functions' owner is the role that runs this migration
-- (DATABASE_OWNER_URL). Under FORCE an owner that is neither a superuser
-- nor BYPASSRLS sees no membership: every add would be 'forbidden' and every
-- sign-in would fail, with nothing to say why. The guard below refuses that
-- role, as 0004's to 0007's do.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. staff_add and staff_deactivate, and sign_in_lookup, login_code_issue, login_code_check, auth_session_create and auth_session_lookup as this migration replaces them, run as this role and would find no membership under row-level security. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

-- When the membership was deactivated. NULL means active.
ALTER TABLE memberships ADD COLUMN deactivated_at timestamptz;

-- 0004's sign-in lookup, ignoring a deactivated membership.
CREATE OR REPLACE FUNCTION public.sign_in_lookup(identifier text)
RETURNS TABLE (staff_id text, clinic_id text, role text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT m.staff_id, m.clinic_id, m.role
  FROM public.staff s
  JOIN public.memberships m ON m.staff_id = s.id AND m.deactivated_at IS NULL
  WHERE s.phone = identifier OR s.email = identifier
$$;

-- 0005's code issue: a deactivated account is 'none', as an unknown
-- identifier is, and the request is still recorded.
CREATE OR REPLACE FUNCTION public.login_code_issue(p_identifier text, p_ip text, p_code_hash text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
  v_staff_id text;
BEGIN
  IF p_identifier IS NULL OR p_identifier = ''
     OR p_ip IS NULL OR p_ip = ''
     OR p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'login_code_issue: invalid argument' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(1, hashtext(p_identifier));
  PERFORM pg_advisory_xact_lock(2, hashtext(p_ip));

  v_now := clock_timestamp();

  DELETE FROM public.login_events e WHERE e.at < v_now - interval '24 hours';
  DELETE FROM public.login_codes c WHERE c.created_at < v_now - interval '24 hours';

  IF (SELECT count(*) FROM public.login_events e
      WHERE e.kind = 'request' AND e.identifier = p_identifier
        AND e.at > v_now - interval '15 minutes') >= 3
     OR (SELECT count(*) FROM public.login_events e
         WHERE e.kind = 'request' AND e.ip = p_ip
           AND e.at > v_now - interval '15 minutes') >= 20 THEN
    RETURN 'limited';
  END IF;

  INSERT INTO public.login_events(kind, identifier, ip, at)
  VALUES ('request', p_identifier, p_ip, v_now);

  SELECT s.id INTO v_staff_id
  FROM public.staff s
  JOIN public.memberships m ON m.staff_id = s.id AND m.deactivated_at IS NULL
  WHERE s.phone = p_identifier OR s.email = p_identifier
  FOR NO KEY UPDATE OF s;

  IF NOT FOUND THEN
    RETURN 'none';
  END IF;

  UPDATE public.login_codes c
  SET used_at = v_now
  WHERE c.staff_id = v_staff_id AND c.used_at IS NULL;

  INSERT INTO public.login_codes(staff_id, code_hash, created_at, expires_at)
  VALUES (v_staff_id, p_code_hash, v_now, v_now + interval '10 minutes');

  RETURN 'issued';
END
$$;

-- 0005's code check: a deactivated account's code is 'invalid', recorded as
-- a failure.
CREATE OR REPLACE FUNCTION public.login_code_check(p_identifier text, p_ip text, p_code_hash text)
RETURNS TABLE (outcome text, staff_id text, clinic_id text, role text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
  v_staff_id text;
  v_clinic_id text;
  v_role text;
BEGIN
  IF p_identifier IS NULL OR p_identifier = ''
     OR p_ip IS NULL OR p_ip = ''
     OR p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'login_code_check: invalid argument' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(1, hashtext(p_identifier));
  PERFORM pg_advisory_xact_lock(2, hashtext(p_ip));

  v_now := clock_timestamp();

  DELETE FROM public.login_events e WHERE e.at < v_now - interval '24 hours';
  DELETE FROM public.login_codes c WHERE c.created_at < v_now - interval '24 hours';

  IF (SELECT count(*) FROM public.login_events e
      WHERE e.kind = 'failure' AND e.identifier = p_identifier
        AND e.at > v_now - interval '15 minutes') >= 5
     OR (SELECT count(*) FROM public.login_events e
         WHERE e.kind = 'failure' AND e.ip = p_ip
           AND e.at > v_now - interval '15 minutes') >= 20 THEN
    RETURN QUERY SELECT 'blocked'::text, NULL::text, NULL::text, NULL::text;
    RETURN;
  END IF;

  UPDATE public.login_codes c
  SET used_at = v_now
  FROM public.staff s
  JOIN public.memberships m ON m.staff_id = s.id AND m.deactivated_at IS NULL
  WHERE (s.phone = p_identifier OR s.email = p_identifier)
    AND c.staff_id = s.id
    AND c.used_at IS NULL
    AND c.expires_at > v_now
    AND c.code_hash = p_code_hash
  RETURNING c.staff_id, m.clinic_id, m.role INTO v_staff_id, v_clinic_id, v_role;

  IF FOUND THEN
    RETURN QUERY SELECT 'ok'::text, v_staff_id, v_clinic_id, v_role;
    RETURN;
  END IF;

  INSERT INTO public.login_events(kind, identifier, ip, at)
  VALUES ('failure', p_identifier, p_ip, v_now);

  RETURN QUERY SELECT 'invalid'::text, NULL::text, NULL::text, NULL::text;
END
$$;

-- 0006's session create: an account with no active membership is 22023.
CREATE OR REPLACE FUNCTION public.auth_session_create(p_token_hash text, p_staff_id text)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_staff_id IS NULL OR p_staff_id = ''
     OR NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.staff_id = p_staff_id AND m.deactivated_at IS NULL) THEN
    RAISE EXCEPTION 'auth_session_create: invalid argument' USING ERRCODE = '22023';
  END IF;

  v_now := clock_timestamp();

  DELETE FROM public.auth_sessions s WHERE s.expires_at < v_now;

  INSERT INTO public.auth_sessions(token_hash, staff_id, created_at, expires_at)
  VALUES (p_token_hash, p_staff_id, v_now, v_now + interval '720 hours');
END
$$;

-- 0006's session lookup: no row for a deactivated account, whatever its
-- session rows say.
CREATE OR REPLACE FUNCTION public.auth_session_lookup(p_token_hash text)
RETURNS TABLE (staff_id text, clinic_id text, role text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT s.staff_id, m.clinic_id, m.role
  FROM public.auth_sessions s
  JOIN public.memberships m ON m.staff_id = s.staff_id AND m.deactivated_at IS NULL
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.expires_at > now();
END
$$;

-- Add a therapist to p_clinic_id, as p_actor_id: 'added'; 'forbidden'
-- unless the actor is an active owner of that clinic; 'taken' when the phone
-- or email belongs to any account, in any clinic, active or not, and then no
-- row is written. The account and its membership share one "createdAt", in
-- 0002's format. Bad arguments: 22023, with no argument in the message.
CREATE FUNCTION public.staff_add(p_clinic_id text, p_actor_id text, p_staff_id text, p_name text, p_phone text, p_email text)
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
      RETURN 'taken';
    END IF;
    RAISE;
  END;

  RETURN 'added';
END
$$;

-- Deactivate a therapist of p_clinic_id, as p_actor_id: 'deactivated';
-- 'forbidden' unless the actor is an active owner of that clinic;
-- 'not_found' when the account has no membership in that clinic;
-- 'not_therapist' for an owner, the actor included; 'already' when it was
-- deactivated before, and then nothing changes. One clock reading sets
-- deactivated_at and revokes every open session of the account. Bad
-- arguments: 22023, with no argument in the message.
CREATE FUNCTION public.staff_deactivate(p_clinic_id text, p_actor_id text, p_staff_id text)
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

  RETURN 'deactivated';
END
$$;

-- A new function is executable by PUBLIC until that is revoked.
REVOKE EXECUTE ON FUNCTION public.staff_add(text, text, text, text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.staff_deactivate(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.staff_add(text, text, text, text, text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.staff_deactivate(text, text, text) TO mada_app;
