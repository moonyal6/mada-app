-- Clinic logo (#268, 268a).
--
-- The clinic's logo and the one function through which its owner saves,
-- replaces and removes it. Two new tables and one SECURITY DEFINER function.
--
-- Tables. clinic_logos holds one row per clinic: the stored type and the
-- image's bytes, at most 1 MiB. No row means there is no logo.
-- clinic_logo_events holds one row per real change: the actor, the old and new
-- SHA-256 and the time, never the bytes. Both tables ENABLE and FORCE
-- row-level security, each with one clinic_isolation policy FOR ALL with USING
-- and WITH CHECK. mada_app gets SELECT on clinic_logos and nothing on
-- clinic_logo_events.
--
-- Function. clinic_logo_set raises 22023 for a bad argument, then 42501 unless
-- the clinic is the one in app.clinic_id. It answers forbidden unless the actor
-- is an active owner of that clinic, otherwise saved or unchanged. A NULL type
-- and image remove the logo. The type and size rules are the table's
-- constraints (23514).
--
-- Lock order. The function locks the clinic's clinics row FOR NO KEY UPDATE
-- before it reads the old hash, so changes take turns. It takes no lock on
-- subscriptions, so it can't deadlock with the seat limit trigger.

CREATE TABLE clinic_logos(
  clinic_id text NOT NULL,
  content_type text NOT NULL,
  image bytea NOT NULL,
  CONSTRAINT clinic_logos_pkey PRIMARY KEY (clinic_id),
  CONSTRAINT clinic_logos_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT clinic_logos_content_type_check CHECK (content_type IN ('image/png', 'image/jpeg')),
  CONSTRAINT clinic_logos_image_check CHECK (octet_length(image) BETWEEN 1 AND 1048576)
);

CREATE TABLE clinic_logo_events(
  id bigint GENERATED ALWAYS AS IDENTITY,
  clinic_id text NOT NULL,
  actor_id text NOT NULL,
  old_sha256 text,
  new_sha256 text,
  at timestamptz NOT NULL,
  CONSTRAINT clinic_logo_events_pkey PRIMARY KEY (id),
  CONSTRAINT clinic_logo_events_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT clinic_logo_events_actor_fkey FOREIGN KEY (actor_id, clinic_id) REFERENCES memberships(staff_id, clinic_id),
  CONSTRAINT clinic_logo_events_change_check CHECK (old_sha256 IS DISTINCT FROM new_sha256)
);

ALTER TABLE clinic_logos ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinic_logos FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON clinic_logos FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

ALTER TABLE clinic_logo_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE clinic_logo_events FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON clinic_logo_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

GRANT SELECT ON clinic_logos TO mada_app;

CREATE FUNCTION public.clinic_logo_set(p_clinic_id text, p_actor_id text, p_content_type text, p_image bytea)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_old text;
  v_new text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = ''
     OR (p_content_type IS NULL) <> (p_image IS NULL) THEN
    RAISE EXCEPTION 'clinic_logo_set: invalid argument' USING ERRCODE = '22023';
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

  PERFORM 1 FROM public.clinics c
  WHERE c.id = p_clinic_id
  FOR NO KEY UPDATE;

  SELECT encode(sha256(l.image), 'hex') INTO v_old
  FROM public.clinic_logos l
  WHERE l.clinic_id = p_clinic_id;
  v_new := encode(sha256(p_image), 'hex');
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN 'unchanged';
  END IF;

  IF p_image IS NULL THEN
    DELETE FROM public.clinic_logos l WHERE l.clinic_id = p_clinic_id;
  ELSE
    INSERT INTO public.clinic_logos(clinic_id, content_type, image)
    VALUES (p_clinic_id, p_content_type, p_image)
    ON CONFLICT (clinic_id) DO UPDATE SET content_type = EXCLUDED.content_type, image = EXCLUDED.image;
  END IF;

  INSERT INTO public.clinic_logo_events(clinic_id, actor_id, old_sha256, new_sha256, at)
  VALUES (p_clinic_id, p_actor_id, v_old, v_new, clock_timestamp());
  RETURN 'saved';
END
$$;

REVOKE EXECUTE ON FUNCTION public.clinic_logo_set(text, text, text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.clinic_logo_set(text, text, text, bytea) TO mada_app;
