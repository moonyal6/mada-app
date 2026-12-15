-- Plan versions: what a clinic pays per seat and what it gets (#128, 128a).
--
-- One new table, plans. No existing table, column or policy changes, and no
-- row is written here: prices are entered by the founder command
-- (scripts/founder.mjs), never by a migration or the seed.
--
-- A plan version is one row, keyed by (code, version). The code is one of the
-- three tiers: individual, clinic, enterprise. A version records the price per
-- seat in whole halalas (1 SAR = 100 halalas), the least and most seats, the
-- report allowance per seat (NULL means unlimited), the feature names it
-- includes, and when it was created. Amounts and counts are integers.
--
-- A version is frozen when it is created. Only four columns stay mutable:
-- name_ar, name_en, public and active. The BEFORE UPDATE trigger plans_frozen
-- copies the old row, takes those four from the new one, and refuses any other
-- difference (SQLSTATE 55000). A column added later is frozen unless the
-- trigger is changed. A later json column would break the IS DISTINCT FROM
-- comparison (json has no equality), so it would need a different comparison.
-- A later migration that backfills a column of this table must run
-- ALTER TABLE plans DISABLE TRIGGER plans_frozen around the backfill.
--
-- Retiring a version sets active from true to false. It can't be undone, and a
-- version is never deleted. "Hidden from new subscriptions" is a contract for
-- later writers: a new subscription may only take an active version, and
-- self-serve offers only versions that are active and public. "Requires
-- active" applies to new subscriptions only; a renewal keeps its version.
-- At most one version per code is active (the partial unique index), and the
-- founder command retires the old one in the transaction that creates the next.
--
-- Tier rules, as CHECKs: an individual version has min = max = 1 seats and an
-- allowance; a clinic version has at least 2 seats and an unlimited allowance;
-- an enterprise version is never public. Every clinic version includes
-- impact_dashboard and no individual version does (plans_dashboard_check).
-- A feature shipped later goes into new versions only; existing versions are
-- never backfilled.
--
-- #129 plugs in with FOREIGN KEY (plan_code, plan_version) REFERENCES
-- plans(code, version), NO ACTION, so a version with subscribers can't be
-- deleted. Nothing here changes for that.
--
-- mada_app may only SELECT. There is no row-level security: plans are global,
-- like clinics. Nothing restrains the role that runs migrations except the
-- trigger, which binds it too.
--
-- No guard block, as in 0014: the table has no row-level security and the
-- function reads no table, so it doesn't matter whether the role that runs
-- this migration (DATABASE_OWNER_URL) can see rows under row-level security.

CREATE TABLE plans(
  code text NOT NULL,
  version integer NOT NULL,
  name_ar text NOT NULL,
  name_en text NOT NULL,
  price_per_seat_halalas integer NOT NULL,
  min_seats integer NOT NULL,
  max_seats integer NOT NULL,
  report_allowance_per_seat integer,
  features text[] NOT NULL,
  active boolean NOT NULL,
  public boolean NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT plans_pkey PRIMARY KEY (code, version),
  CONSTRAINT plans_code_check CHECK (code IN ('individual', 'clinic', 'enterprise')),
  CONSTRAINT plans_version_check CHECK (version >= 1),
  CONSTRAINT plans_names_check CHECK (name_ar <> '' AND name_en <> ''),
  CONSTRAINT plans_price_check CHECK (price_per_seat_halalas > 0),
  CONSTRAINT plans_seats_check CHECK (min_seats >= 1 AND max_seats >= min_seats),
  CONSTRAINT plans_allowance_check CHECK (report_allowance_per_seat IS NULL OR report_allowance_per_seat > 0),
  CONSTRAINT plans_features_check CHECK (features <@ ARRAY['impact_dashboard']::text[]),
  CONSTRAINT plans_dashboard_check CHECK (
    (code <> 'clinic' OR features @> ARRAY['impact_dashboard']::text[])
    AND (code <> 'individual' OR NOT (features @> ARRAY['impact_dashboard']::text[]))
  ),
  CONSTRAINT plans_tier_check CHECK (
    (code <> 'individual' OR (min_seats = 1 AND max_seats = 1 AND report_allowance_per_seat IS NOT NULL))
    AND (code <> 'clinic' OR (min_seats >= 2 AND report_allowance_per_seat IS NULL))
    AND (code <> 'enterprise' OR NOT public)
  )
);
CREATE UNIQUE INDEX plans_one_active_per_code ON plans(code) WHERE active;
GRANT SELECT ON plans TO mada_app;

CREATE FUNCTION public.plans_frozen()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_allowed public.plans;
BEGIN
  v_allowed := OLD;
  v_allowed.name_ar := NEW.name_ar;
  v_allowed.name_en := NEW.name_en;
  v_allowed.active := NEW.active;
  v_allowed.public := NEW.public;
  IF NEW IS DISTINCT FROM v_allowed THEN
    RAISE EXCEPTION 'plans: plan % version % can''t change its key, price, seats, report allowance, features or created_at. Create a new version instead.', OLD.code, OLD.version
      USING ERRCODE = '55000';
  END IF;
  IF NEW.active AND NOT OLD.active THEN
    RAISE EXCEPTION 'plans: plan % version % is retired and can''t be made active again. Create a new version instead.', OLD.code, OLD.version
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

REVOKE EXECUTE ON FUNCTION public.plans_frozen() FROM PUBLIC;

CREATE TRIGGER plans_frozen
  BEFORE UPDATE ON plans
  FOR EACH ROW EXECUTE FUNCTION public.plans_frozen();
