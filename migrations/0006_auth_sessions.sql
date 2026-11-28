-- Sign-in sessions (#46, 46a).
--
-- One table and three functions. The app calls them for the session cookie,
-- mada_session: sign-in creates a session, every request looks it up, and
-- sign-out revokes it.
--
-- `auth_sessions` is one row per sign-in. Only the SHA-256 hex of the
-- cookie's token is kept (the app hashes it; the CHECK refuses anything
-- that is not 64 hex characters), with the account, when it was created,
-- when it expires (720 hours later, by the database clock) and when it was
-- revoked. No clinic_id: the clinic and role are read live from
-- memberships on every lookup, so a role change or a removed membership
-- applies on the next request. A revoked row stays until it expires.
--
-- The app role gets nothing on the table: no grant, and row-level security
-- enabled and forced with no policy. It reaches the table only through the
-- three functions, which run as their owner (SECURITY DEFINER) with
-- search_path pinned and every table schema-qualified, like 0005's. Only
-- mada_app may call them. The bodies carry no comments: a test reads them.
--
-- auth_session_create reads the clock once and uses that reading for the
-- prune of expired rows and for the new row, as 0005's functions do.
--
-- The functions' owner is the role that runs this migration
-- (DATABASE_OWNER_URL). Under FORCE with no policy, an owner that is
-- neither a superuser nor BYPASSRLS reads no rows and may not insert one:
-- every call would fail (42501). The guard below refuses that role, as
-- 0004's and 0005's do.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. auth_session_create, auth_session_lookup and auth_session_revoke run as this role and could not read or write their table under row-level security. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

-- A sign-in. Only the token's hash is kept.
CREATE TABLE auth_sessions(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT auth_sessions_pkey PRIMARY KEY,
  token_hash text NOT NULL,
  staff_id text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  role text,
  CONSTRAINT auth_sessions_token_hash_key UNIQUE (token_hash),
  CONSTRAINT auth_sessions_staff_id_fkey FOREIGN KEY (staff_id) REFERENCES staff(id),
  CONSTRAINT auth_sessions_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$')
);

-- An account's sessions; the prune.
CREATE INDEX auth_sessions_staff_id_idx ON auth_sessions(staff_id);
CREATE INDEX auth_sessions_expires_at_idx ON auth_sessions(expires_at);

-- No policy and no grant: the app role can't touch the table, and under
-- FORCE neither can an owner without BYPASSRLS.
ALTER TABLE auth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_sessions FORCE ROW LEVEL SECURITY;

-- Create a session for an account with a membership; it lasts 720 hours.
-- Expired rows are deleted first. Bad arguments, or an account with no
-- membership: 22023, with no argument in the message, and nothing changes.
CREATE FUNCTION public.auth_session_create(p_token_hash text, p_staff_id text)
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
     OR NOT EXISTS (SELECT 1 FROM public.memberships m WHERE m.staff_id = p_staff_id) THEN
    RAISE EXCEPTION 'auth_session_create: invalid argument' USING ERRCODE = '22023';
  END IF;

  v_now := clock_timestamp();

  DELETE FROM public.auth_sessions s WHERE s.expires_at < v_now;

  INSERT INTO public.auth_sessions(token_hash, staff_id, created_at, expires_at, role)
  SELECT p_token_hash, p_staff_id, v_now, v_now + interval '720 hours', m.role FROM public.memberships m WHERE m.staff_id = p_staff_id LIMIT 1;
END
$$;

-- Look a session up: its account, with the clinic and role of the
-- account's membership, read now. No row when the session is unknown,
-- revoked or expired, or the account has no membership. RETURNS TABLE
-- makes staff_id, clinic_id and role variables in the body, so every
-- column there is qualified.
CREATE FUNCTION public.auth_session_lookup(p_token_hash text)
RETURNS TABLE (staff_id text, clinic_id text, role text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  SELECT s.staff_id, m.clinic_id, s.role
  FROM public.auth_sessions s
  JOIN public.memberships m ON m.staff_id = s.staff_id
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.expires_at > now();
END
$$;

-- Revoke a session: true if one that was not yet revoked now is, otherwise
-- false. Never NULL.
CREATE FUNCTION public.auth_session_revoke(p_token_hash text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.auth_sessions s
  SET revoked_at = now()
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL;
  RETURN FOUND;
END
$$;

-- A new function is executable by PUBLIC until that is revoked.
REVOKE EXECUTE ON FUNCTION public.auth_session_create(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.auth_session_lookup(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.auth_session_revoke(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_session_create(text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.auth_session_lookup(text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.auth_session_revoke(text) TO mada_app;
