-- Cancellations (#142, 142a).
--
-- The database half of cancelling a subscription from the billing page: the
-- owner cancels an active, paid clinic, keeps full access to the end of the
-- paid period, and may undo until then. At the period end the existing job
-- moves the clinic to read_only, nothing more is charged, and the saved card
-- is due for removal at the provider. One new table, one helper, six
-- SECURITY DEFINER functions. Nothing calls them yet (142b wires the card
-- removal into the renewals pass, 142c the owner's routes and the page).
--
-- Table. subscription_cancellations is one row per event and is immutable: no
-- row is ever changed, and the state of a cancellation is worked out from the
-- latest rows. kind is cancel, undo or card_removed. period_end is the
-- subscription's current_period_end when the row was written. requested_by is
-- the owner who acted, and is NULL exactly for card_removed. ENABLE and FORCE
-- row-level security, with one clinic_isolation policy FOR ALL with USING and
-- WITH CHECK. No identity but the key, no default, and no grant to mada_app:
-- only the functions below reach the table. The two triggers run
-- payments_refuse (0024), which raises 55000 on UPDATE, DELETE and TRUNCATE.
--
-- Helper. cancellation_latest(clinic, period_end) answers the kind of the
-- newest cancel or undo row for that clinic and period end, or NULL. A
-- card_removed row never counts. It is SECURITY INVOKER and nobody but the
-- owner may execute it.
--
-- Predicates. t is the database's billing_now(), read once per call.
--   P1, eligible: status active, plan individual or clinic, no price override,
--   a period with start <= t < end, and no renewal row for the current end.
--   This is the predicate of a plan change (0027).
--   P2, live: status cancelled, a plan, end > t, and the latest row for the
--   current end is a cancel. A cancelled status set by the founder has no row,
--   so the owner can not undo it.
--   P3, card due: status cancelled or read_only, end <= t, the latest row for
--   the current end is a cancel, and a card token exists for the clinic.
--   Owner: an active owner membership of the actor in the clinic.
--
-- Contract. cancellation_state tells cancellable (P1), cancelled (P2) or none,
-- and takes no lock. cancellation_request cancels: forbidden, not_allowed,
-- payment_in_progress (a pending attempt of the clinic on one of its open
-- tables of charges started in the last 15 minutes) or cancelled. It writes
-- the cancel row and moves only the status to cancelled. cancellation_undo
-- answers forbidden, not_allowed or resumed, and moves only the status back to
-- active. cancellation_cards_due is only a hint: the clinic ids under P3.
-- cancellation_card_begin locks the subscription row and answers remove with
-- the token, or not_due, and writes nothing: the caller keeps the lock while
-- it calls the provider. cancellation_card_removed answers not_due, changed (a
-- different token is held now) or removed, after it has deleted the card rows
-- of that clinic and written the card_removed row. A NULL or blank argument
-- raises 22023 before anything is read.
--
-- Lock order, the same in every writer: the subscription row (FOR NO KEY
-- UPDATE), then the attempts and the charge tables (reads only), then the card
-- token row (FOR UPDATE), then the card rows. This is 0023 and 0028's order, so
-- there is no cycle with checkout, renewal, plan change, the staff functions or
-- the scheduled job. cancellation_state and cancellation_cards_due take no
-- lock.
--
-- Cause. A cancel or an undo sets mada.subscription_cause to owner around the
-- one statement that moves the subscription: save the current value,
-- set_config with a transaction-local flag, restore it. It is never a
-- function-level setting of a custom mada.* name, which a non-superuser owner
-- can't create. Only the status column changes, and no body lists the seats
-- column, so 0019's seat trigger never fires from this file.
--
-- Traps in tests that scan this file or the function bodies. Comments are
-- allowed in the file but none are allowed inside a function body. No
-- exception handler in any body: a failure is a RAISE with an error code, or an
-- early return. Every table in a body is written public.name. No function name
-- starts with the subscription prefix. The plans scan (PL8) reads this file
-- too, comments included, so no write verb is followed by the plans table and
-- no price-named or halala-named identifier is followed by an equals sign or a
-- colon and a digit. The word for removal appears only in
-- cancellation_card_removed, and only on the two card tables. No standalone
-- word for the clinical table anywhere.
--
-- The DO guard below is 0024's: the definer functions read memberships,
-- subscriptions and card tables under FORCE row-level security with no clinic
-- context, so the owner must be a superuser or BYPASSRLS.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. 0029 defines SECURITY DEFINER functions that read memberships, subscriptions and card tokens, which are under row-level security, with no clinic context. Owned by a role that is neither a superuser nor BYPASSRLS they would see no rows. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

CREATE TABLE subscription_cancellations(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT subscription_cancellations_pkey PRIMARY KEY,
  clinic_id text NOT NULL,
  kind text NOT NULL,
  period_end timestamptz NOT NULL,
  requested_by text,
  created_at timestamptz NOT NULL,
  CONSTRAINT subscription_cancellations_clinic_id_fkey FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT subscription_cancellations_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES staff(id),
  CONSTRAINT subscription_cancellations_kind_check CHECK (kind IN ('cancel', 'undo', 'card_removed')),
  CONSTRAINT subscription_cancellations_requested_by_check CHECK ((kind = 'card_removed') = (requested_by IS NULL))
);
ALTER TABLE subscription_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_cancellations FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON subscription_cancellations FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));

CREATE TRIGGER subscription_cancellations_no_change
  BEFORE UPDATE OR DELETE ON subscription_cancellations
  FOR EACH ROW EXECUTE FUNCTION public.payments_refuse();
CREATE TRIGGER subscription_cancellations_no_truncate
  BEFORE TRUNCATE ON subscription_cancellations
  FOR EACH STATEMENT EXECUTE FUNCTION public.payments_refuse();

CREATE FUNCTION public.cancellation_latest(p_clinic_id text, p_period_end timestamptz)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_kind text;
BEGIN
  SELECT c.kind INTO v_kind
  FROM public.subscription_cancellations c
  WHERE c.clinic_id = p_clinic_id
    AND c.kind IN ('cancel', 'undo')
    AND c.period_end = p_period_end
  ORDER BY c.id DESC
  LIMIT 1;
  RETURN v_kind;
END
$$;

CREATE FUNCTION public.cancellation_state(p_clinic_id text, p_actor_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'a cancellation state needs a clinic and an actor' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.staff_id = p_actor_id AND m.clinic_id = p_clinic_id
      AND m.role = 'owner' AND m.deactivated_at IS NULL
  ) THEN
    RETURN jsonb_build_object('result', 'forbidden');
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'ok', 'state', 'none', 'period_end', NULL);
  END IF;

  IF v_sub.status = 'active'
     AND v_sub.plan_code IN ('individual', 'clinic')
     AND v_sub.price_per_seat_override_halalas IS NULL
     AND v_sub.current_period_start IS NOT NULL
     AND v_sub.current_period_end IS NOT NULL
     AND v_sub.current_period_start <= t
     AND v_sub.current_period_end > t
     AND NOT EXISTS (
       SELECT 1 FROM public.subscription_renewals r
       WHERE r.clinic_id = p_clinic_id AND r.period_start = v_sub.current_period_end
     ) THEN
    RETURN jsonb_build_object('result', 'ok', 'state', 'cancellable', 'period_end', v_sub.current_period_end);
  END IF;

  IF v_sub.status = 'cancelled'
     AND v_sub.plan_code IS NOT NULL
     AND v_sub.current_period_end > t
     AND public.cancellation_latest(p_clinic_id, v_sub.current_period_end) IS NOT DISTINCT FROM 'cancel' THEN
    RETURN jsonb_build_object('result', 'ok', 'state', 'cancelled', 'period_end', v_sub.current_period_end);
  END IF;

  RETURN jsonb_build_object('result', 'ok', 'state', 'none', 'period_end', NULL);
END
$$;

CREATE FUNCTION public.cancellation_request(p_clinic_id text, p_actor_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
  v_saved text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'a cancellation needs a clinic and an actor' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.staff_id = p_actor_id AND m.clinic_id = p_clinic_id
      AND m.role = 'owner' AND m.deactivated_at IS NULL
  ) THEN
    RETURN jsonb_build_object('result', 'forbidden');
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id
  FOR NO KEY UPDATE OF s;
  IF NOT FOUND
     OR v_sub.status <> 'active'
     OR v_sub.plan_code IS NULL
     OR v_sub.plan_code NOT IN ('individual', 'clinic')
     OR v_sub.price_per_seat_override_halalas IS NOT NULL
     OR v_sub.current_period_start IS NULL
     OR v_sub.current_period_end IS NULL
     OR v_sub.current_period_start > t
     OR v_sub.current_period_end <= t
     OR EXISTS (
       SELECT 1 FROM public.subscription_renewals r
       WHERE r.clinic_id = p_clinic_id AND r.period_start = v_sub.current_period_end
     ) THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.subscription_invoice_attempts a
    JOIN public.subscription_invoices i ON i.number = a.invoice_number AND i.clinic_id = a.clinic_id
    WHERE a.clinic_id = p_clinic_id
      AND a.status = 'pending'
      AND i.status = 'open'
      AND a.started_at > t - interval '15 minutes'
  ) THEN
    RETURN jsonb_build_object('result', 'payment_in_progress');
  END IF;

  INSERT INTO public.subscription_cancellations(clinic_id, kind, period_end, requested_by, created_at)
  VALUES (p_clinic_id, 'cancel', v_sub.current_period_end, p_actor_id, now());

  v_saved := current_setting('mada.subscription_cause', true);
  PERFORM set_config('mada.subscription_cause', 'owner', true);
  UPDATE public.subscriptions s SET status = 'cancelled' WHERE s.clinic_id = p_clinic_id;
  PERFORM set_config('mada.subscription_cause', coalesce(v_saved, ''), true);

  RETURN jsonb_build_object('result', 'cancelled', 'period_end', v_sub.current_period_end);
END
$$;

CREATE FUNCTION public.cancellation_undo(p_clinic_id text, p_actor_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
  v_saved text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'an undo needs a clinic and an actor' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.staff_id = p_actor_id AND m.clinic_id = p_clinic_id
      AND m.role = 'owner' AND m.deactivated_at IS NULL
  ) THEN
    RETURN jsonb_build_object('result', 'forbidden');
  END IF;

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id
  FOR NO KEY UPDATE OF s;
  IF NOT FOUND
     OR v_sub.status <> 'cancelled'
     OR v_sub.plan_code IS NULL
     OR v_sub.current_period_end IS NULL
     OR v_sub.current_period_end <= t
     OR public.cancellation_latest(p_clinic_id, v_sub.current_period_end) IS DISTINCT FROM 'cancel' THEN
    RETURN jsonb_build_object('result', 'not_allowed');
  END IF;

  INSERT INTO public.subscription_cancellations(clinic_id, kind, period_end, requested_by, created_at)
  VALUES (p_clinic_id, 'undo', v_sub.current_period_end, p_actor_id, now());

  v_saved := current_setting('mada.subscription_cause', true);
  PERFORM set_config('mada.subscription_cause', 'owner', true);
  UPDATE public.subscriptions s SET status = 'active' WHERE s.clinic_id = p_clinic_id;
  PERFORM set_config('mada.subscription_cause', coalesce(v_saved, ''), true);

  RETURN jsonb_build_object('result', 'resumed');
END
$$;

CREATE FUNCTION public.cancellation_cards_due()
RETURNS text[]
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_ids text[];
BEGIN
  t := public.billing_now();

  SELECT coalesce(array_agg(s.clinic_id ORDER BY s.clinic_id COLLATE "C"), ARRAY[]::text[]) INTO v_ids
  FROM public.subscriptions s
  WHERE s.status IN ('cancelled', 'read_only')
    AND s.current_period_end IS NOT NULL
    AND s.current_period_end <= t
    AND public.cancellation_latest(s.clinic_id, s.current_period_end) IS NOT DISTINCT FROM 'cancel'
    AND EXISTS (
      SELECT 1 FROM public.subscription_card_tokens k WHERE k.clinic_id = s.clinic_id
    );

  RETURN v_ids;
END
$$;

CREATE FUNCTION public.cancellation_card_begin(p_clinic_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
  v_token text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = '' THEN
    RAISE EXCEPTION 'a card removal needs a clinic' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id
  FOR NO KEY UPDATE OF s;
  IF NOT FOUND
     OR v_sub.status NOT IN ('cancelled', 'read_only')
     OR v_sub.current_period_end IS NULL
     OR v_sub.current_period_end > t
     OR public.cancellation_latest(p_clinic_id, v_sub.current_period_end) IS DISTINCT FROM 'cancel' THEN
    RETURN jsonb_build_object('result', 'not_due');
  END IF;

  SELECT k.token INTO v_token
  FROM public.subscription_card_tokens k
  WHERE k.clinic_id = p_clinic_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'not_due');
  END IF;

  RETURN jsonb_build_object('result', 'remove', 'token', v_token);
END
$$;

CREATE FUNCTION public.cancellation_card_removed(p_clinic_id text, p_token text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  t timestamptz;
  v_sub public.subscriptions;
  v_token text;
BEGIN
  IF p_clinic_id IS NULL OR btrim(p_clinic_id) = ''
     OR p_token IS NULL OR btrim(p_token) = '' THEN
    RAISE EXCEPTION 'a card removal needs a clinic and a token' USING ERRCODE = '22023';
  END IF;

  t := public.billing_now();

  SELECT s.* INTO v_sub
  FROM public.subscriptions s
  WHERE s.clinic_id = p_clinic_id
  FOR NO KEY UPDATE OF s;
  IF NOT FOUND
     OR v_sub.status NOT IN ('cancelled', 'read_only')
     OR v_sub.current_period_end IS NULL
     OR v_sub.current_period_end > t
     OR public.cancellation_latest(p_clinic_id, v_sub.current_period_end) IS DISTINCT FROM 'cancel' THEN
    RETURN 'not_due';
  END IF;

  SELECT k.token INTO v_token
  FROM public.subscription_card_tokens k
  WHERE k.clinic_id = p_clinic_id
  FOR UPDATE OF k;
  IF NOT FOUND THEN
    RETURN 'not_due';
  END IF;
  IF v_token <> p_token THEN
    RETURN 'changed';
  END IF;

  DELETE FROM public.subscription_cards c WHERE c.clinic_id = p_clinic_id;
  DELETE FROM public.subscription_card_tokens k WHERE k.clinic_id = p_clinic_id AND k.token = p_token;

  INSERT INTO public.subscription_cancellations(clinic_id, kind, period_end, requested_by, created_at)
  VALUES (p_clinic_id, 'card_removed', v_sub.current_period_end, NULL, now());

  RETURN 'removed';
END
$$;

REVOKE EXECUTE ON FUNCTION public.cancellation_latest(text, timestamptz) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.cancellation_state(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.cancellation_request(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.cancellation_undo(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.cancellation_cards_due() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.cancellation_card_begin(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.cancellation_card_removed(text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.cancellation_state(text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.cancellation_request(text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.cancellation_undo(text, text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.cancellation_cards_due() TO mada_app;
GRANT EXECUTE ON FUNCTION public.cancellation_card_begin(text) TO mada_app;
GRANT EXECUTE ON FUNCTION public.cancellation_card_removed(text, text) TO mada_app;
