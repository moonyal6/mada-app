-- Clinic profile (#267, 267a).
--
-- The clinic's phone and address, and the one function through which its owner
-- saves them together with the clinic's name. Two new tables and one SECURITY
-- DEFINER function.
--
-- Tables. clinic_profiles holds one row per clinic: its phone and address. No
-- row means they were never filled in; nothing is backfilled. The name stays
-- in clinics.name. clinics has no row-level security and mada_app may read all
-- of it, so the two new fields don't go there. clinic_profile_events holds one
-- row per real change: the actor, the old and new values and the time. Both
-- tables ENABLE and FORCE row-level security, each with one clinic_isolation
-- policy FOR ALL with USING and WITH CHECK. mada_app gets SELECT on
-- clinic_profiles and nothing on clinic_profile_events.
--
-- Function. clinic_profile_save raises 22023 for a bad argument, then 42501
-- unless the clinic is the one in app.clinic_id. It answers forbidden unless
-- the actor is an active owner of that clinic, otherwise saved or unchanged.
-- The phone and address rules are the table's constraints (23514). Of clinics
-- it writes name only. mada_app has no write grant on clinics.
--
-- Lock order. The function locks the clinic's clinics row FOR NO KEY UPDATE
-- before it reads the old values, so saves take turns. It takes no lock on
-- subscriptions, so it can't deadlock with the seat limit trigger.

CREATE TABLE clinic_profiles(
  clinic_id text NOT NULL,
  phone text NOT NULL,
  address text NOT NULL,
  CONSTRAINT clinic_profiles_pkey PRIMARY KEY (clinic_id),
  CONSTRAINT clinic_profiles_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT clinic_profiles_phone_check CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
  CONSTRAINT clinic_profiles_address_check CHECK (address = btrim(address) AND char_length(address) BETWEEN 1 AND 300)
);

CREATE TABLE clinic_profile_events(
  id bigint GENERATED ALWAYS AS IDENTITY,
  clinic_id text NOT NULL,
  actor_id text NOT NULL,
  old_name text NOT NULL,
  new_name text NOT NULL,
  old_phone text,
  new_phone text NOT NULL,
  old_address text,
  new_address text NOT NULL,
  at timestamptz NOT NULL,
  CONSTRAINT clinic_profile_events_pkey PRIMARY KEY (id),
  CONSTRAINT clinic_profile_events_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT clinic_profile_events_actor_fkey FOREIGN KEY (actor_id, clinic_id) REFERENCES memberships(staff_id, clinic_id)
);

ALTER TABLE clinic_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinic_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON clinic_profiles FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

ALTER TABLE clinic_profile_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinic_profile_events FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON clinic_profile_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

GRANT SELECT ON clinic_profiles TO mada_app;

CREATE FUNCTION public.clinic_profile_save(p_clinic_id text, p_actor_id text, p_name text, p_phone text, p_address text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_name text;
  v_phone text;
  v_address text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = ''
     OR p_name IS NULL OR p_name <> btrim(p_name) OR char_length(p_name) NOT BETWEEN 1 AND 100
     OR p_phone IS NULL OR p_address IS NULL THEN
    RAISE EXCEPTION 'clinic_profile_save: invalid argument' USING ERRCODE = '22023';
  END IF;
  IF p_clinic_id IS DISTINCT FROM nullif(current_setting('app.clinic_id', true), '') THEN
    RAISE EXCEPTION 'not this clinic' USING ERRCODE = '42501';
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

  SELECT c.name INTO v_name FROM public.clinics c
  WHERE c.id = p_clinic_id
  FOR NO KEY UPDATE;

  SELECT p.phone, p.address INTO v_phone, v_address
  FROM public.clinic_profiles p
  WHERE p.clinic_id = p_clinic_id;

  IF v_name = p_name AND v_phone IS NOT DISTINCT FROM p_phone AND v_address IS NOT DISTINCT FROM p_address THEN
    RETURN 'unchanged';
  END IF;

  UPDATE public.clinics c SET name = p_name
  WHERE c.id = p_clinic_id AND c.name <> p_name;

  INSERT INTO public.clinic_profiles(clinic_id, phone, address)
  VALUES (p_clinic_id, p_phone, p_address)
  ON CONFLICT (clinic_id) DO UPDATE SET phone = EXCLUDED.phone, address = EXCLUDED.address;

  INSERT INTO public.clinic_profile_events(clinic_id, actor_id, old_name, new_name, old_phone, new_phone, old_address, new_address, at)
  VALUES (p_clinic_id, p_actor_id, v_name, p_name, v_phone, p_phone, v_address, p_address, clock_timestamp());
  RETURN 'saved';
END
$$;

REVOKE EXECUTE ON FUNCTION public.clinic_profile_save(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.clinic_profile_save(text, text, text, text, text) TO mada_app;
