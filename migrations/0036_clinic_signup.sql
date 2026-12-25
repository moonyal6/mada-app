-- Clinic sign-up: create the clinic and its owner (#271, 271a).
--
-- Two tables, two functions and one widened CHECK. A person proves they own
-- an email with a code, and the same call that checks it creates the clinic,
-- its owner account and the record of the terms they accepted. The trial
-- comes from the existing trigger on clinics.
--
-- `signup_codes` is one row per code issued to an email that need not have
-- an account, so login_codes, which references one, can't hold it. Only the
-- code's SHA-256 hex is kept. The app role gets nothing on it: row-level
-- security enabled and forced with no policy, and no grant.
--
-- `terms_acceptances` is which version of the terms an owner accepted, and
-- when. It carries the standard clinic_isolation policy, has no grant, and
-- refuses UPDATE, DELETE and TRUNCATE with payments_refuse (55000). A clinic
-- made by scripts/founder.mjs has no row.
--
-- Sign-up's caps count in `login_events`, with two new kinds, so login and
-- sign-up can't use up or get around each other's.
--
-- signup_code_issue never looks an account up, so asking for a code can't
-- tell whether one exists. signup_complete inserts the account first and
-- lets staff_email_key refuse a taken email: the answer is then the same
-- as for a wrong code. Both take advisory locks on the email (class 6), then
-- the address (class 7), and read the clock once, after the locks. The
-- bodies carry no comments: a test reads them.
--
-- The functions' owner is the role that runs this migration
-- (DATABASE_OWNER_URL). Under FORCE an owner that is neither a superuser
-- nor BYPASSRLS could not read or write these tables, so the guard below
-- refuses that role, as 0005's does.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. signup_code_issue and signup_complete run as this role and could not read or write their tables under row-level security. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

ALTER TABLE login_events DROP CONSTRAINT login_events_kind_check;
ALTER TABLE login_events ADD CONSTRAINT login_events_kind_check
  CHECK (kind IN ('request', 'failure', 'signup_request', 'signup_failure'));

-- A code issued to an email. Only its hash is kept.
CREATE TABLE signup_codes(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT signup_codes_pkey PRIMARY KEY,
  email text NOT NULL,
  code_hash text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CONSTRAINT signup_codes_code_hash_format CHECK (code_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX signup_codes_email_idx ON signup_codes(email);

CREATE TABLE terms_acceptances(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT terms_acceptances_pkey PRIMARY KEY,
  clinic_id text NOT NULL,
  staff_id text NOT NULL,
  version text NOT NULL,
  accepted_at timestamptz NOT NULL,
  CONSTRAINT terms_acceptances_membership_fkey FOREIGN KEY (staff_id, clinic_id) REFERENCES memberships(staff_id, clinic_id),
  CONSTRAINT terms_acceptances_version_check CHECK (version ~ '^[A-Za-z0-9._-]{1,40}$')
);

ALTER TABLE signup_codes      ENABLE ROW LEVEL SECURITY;
ALTER TABLE signup_codes      FORCE ROW LEVEL SECURITY;
ALTER TABLE terms_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE terms_acceptances FORCE ROW LEVEL SECURITY;

CREATE POLICY clinic_isolation ON terms_acceptances FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TRIGGER terms_acceptances_no_change
  BEFORE UPDATE OR DELETE ON terms_acceptances
  FOR EACH ROW EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER terms_acceptances_no_truncate
  BEFORE TRUNCATE ON terms_acceptances
  FOR EACH STATEMENT EXECUTE FUNCTION public.payments_refuse();

-- Issue a code: 'issued', or 'limited' (3 requests for the email, or 20 from
-- the address, in the last 15 minutes; a refused request is not recorded).
-- A new code retires the email's earlier ones. Bad arguments: 22023.
CREATE FUNCTION public.signup_code_issue(p_email text, p_ip text, p_code_hash text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
BEGIN
  IF p_email IS NULL OR p_email = ''
     OR p_email <> lower(p_email) OR p_email !~ '^[^@[:space:]]+@[^@[:space:]]+$'
     OR p_ip IS NULL OR p_ip = ''
     OR p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'signup_code_issue: invalid argument' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(6, hashtext(p_email));
  PERFORM pg_advisory_xact_lock(7, hashtext(p_ip));

  v_now := clock_timestamp();

  DELETE FROM public.login_events e WHERE e.at < v_now - interval '24 hours';
  DELETE FROM public.signup_codes c WHERE c.created_at < v_now - interval '24 hours';

  IF (SELECT count(*) FROM public.login_events e
      WHERE e.kind = 'signup_request' AND e.identifier = p_email
        AND e.at > v_now - interval '15 minutes') >= 3
     OR (SELECT count(*) FROM public.login_events e
         WHERE e.kind = 'signup_request' AND e.ip = p_ip
           AND e.at > v_now - interval '15 minutes') >= 20 THEN
    RETURN 'limited';
  END IF;

  INSERT INTO public.login_events(kind, identifier, ip, at)
  VALUES ('signup_request', p_email, p_ip, v_now);

  UPDATE public.signup_codes c
  SET used_at = v_now
  WHERE c.email = p_email AND c.used_at IS NULL;

  INSERT INTO public.signup_codes(email, code_hash, created_at, expires_at)
  VALUES (p_email, p_code_hash, v_now, v_now + interval '10 minutes');

  RETURN 'issued';
END
$$;

-- Check a code and create the clinic: 'created'; 'invalid', recorded as a
-- failure, for a wrong, used or expired code and for an email that already
-- has an account; or 'blocked' (5 failures for the email, or 20 from the
-- address, in the last 15 minutes), not recorded. Only staff_email_key is
-- caught: any other error rolls everything back. Bad arguments: 22023.
CREATE FUNCTION public.signup_complete(p_email text, p_ip text, p_code_hash text, p_clinic_id text, p_clinic_name text, p_staff_id text, p_owner_name text, p_terms_version text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz;
  v_at text;
  v_constraint text;
BEGIN
  IF p_email IS NULL OR p_email = ''
     OR p_email <> lower(p_email) OR p_email !~ '^[^@[:space:]]+@[^@[:space:]]+$'
     OR p_ip IS NULL OR p_ip = ''
     OR p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$'
     OR p_clinic_id IS NULL OR p_clinic_id = ''
     OR p_staff_id IS NULL OR p_staff_id = ''
     OR p_clinic_name IS NULL OR p_clinic_name <> btrim(p_clinic_name)
     OR char_length(p_clinic_name) NOT BETWEEN 1 AND 100
     OR p_owner_name IS NULL OR p_owner_name <> btrim(p_owner_name)
     OR char_length(p_owner_name) NOT BETWEEN 1 AND 100
     OR p_terms_version IS NULL OR p_terms_version !~ '^[A-Za-z0-9._-]{1,40}$' THEN
    RAISE EXCEPTION 'signup_complete: invalid argument' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(6, hashtext(p_email));
  PERFORM pg_advisory_xact_lock(7, hashtext(p_ip));

  v_now := clock_timestamp();

  DELETE FROM public.login_events e WHERE e.at < v_now - interval '24 hours';
  DELETE FROM public.signup_codes c WHERE c.created_at < v_now - interval '24 hours';

  IF (SELECT count(*) FROM public.login_events e
      WHERE e.kind = 'signup_failure' AND e.identifier = p_email
        AND e.at > v_now - interval '15 minutes') >= 5
     OR (SELECT count(*) FROM public.login_events e
         WHERE e.kind = 'signup_failure' AND e.ip = p_ip
           AND e.at > v_now - interval '15 minutes') >= 20 THEN
    RETURN 'blocked';
  END IF;

  UPDATE public.signup_codes c SET used_at = v_now
  WHERE c.email = p_email AND c.used_at IS NULL
    AND c.expires_at > v_now AND c.code_hash = p_code_hash;
  IF FOUND THEN
    v_at := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    BEGIN
      INSERT INTO public.staff(id, name, phone, email, "createdAt")
      VALUES (p_staff_id, p_owner_name, NULL, p_email, v_at);
      INSERT INTO public.clinics(id, name, "createdAt")
      VALUES (p_clinic_id, p_clinic_name, v_at);
      INSERT INTO public.memberships(staff_id, clinic_id, role, "createdAt")
      VALUES (p_staff_id, p_clinic_id, 'owner', v_at);
      INSERT INTO public.terms_acceptances(clinic_id, staff_id, version, accepted_at)
      VALUES (p_clinic_id, p_staff_id, p_terms_version, v_now);
      RETURN 'created';
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint IS DISTINCT FROM 'staff_email_key' THEN RAISE; END IF;
    END;
  END IF;
  INSERT INTO public.login_events(kind, identifier, ip, at)
  VALUES ('signup_failure', p_email, p_ip, v_now);
  RETURN 'invalid';
END
$$;

-- A new function is executable by PUBLIC until that is revoked.
REVOKE EXECUTE ON FUNCTION public.signup_code_issue(text, text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.signup_complete(text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.signup_code_issue(text, text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.signup_complete(text, text, text, text, text, text, text, text) TO mada_app;
