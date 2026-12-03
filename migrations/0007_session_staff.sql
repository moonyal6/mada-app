-- Sessions belong to the signed-in therapist (#48, 48a).
--
-- One column and one backfill.
--
-- `sessions.staff_id` is the account that created the session. The app sets
-- it once, at creation, from the sign-in, and in the same transaction stamps
-- "therapistName" from that account's staff.name. Neither is ever patched,
-- and the API never returns staff_id. Nullable with no default: sessions
-- from before #48 have no account and stay NULL. The foreign key is to
-- staff(id) alone, not to a membership, because an account's membership can
-- move. No index: nothing reads sessions by account yet. No grant and no
-- policy: 0003's table grants on sessions cover a new column, and its
-- policies already apply.
--
-- Before #48 a session created with no name chosen stored "therapistName"
-- '' and displayed a fallback name hardcoded in the app (lib/config.ts).
-- That file goes with #48, so the backfill below writes that name into those
-- rows, once. A typed name is left as it is.
--
-- The backfill runs as the role that runs this migration
-- (DATABASE_OWNER_URL), with no app.clinic_id. sessions is under FORCE
-- row-level security (0003), so an owner that is neither a superuser nor
-- BYPASSRLS sees no row: the UPDATE would succeed, change nothing, and old
-- sessions would show an empty name with nothing to say why. The guard below
-- refuses that role, as 0004's to 0006's do.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'role % is neither a superuser nor BYPASSRLS. The backfill of sessions."therapistName" runs as this role and would update no row under row-level security. Run migrations (DATABASE_OWNER_URL) as a superuser or a BYPASSRLS role.', current_user;
  END IF;
END
$$;

-- The account that created the session. NULL for sessions from before #48.
ALTER TABLE sessions ADD COLUMN staff_id text CONSTRAINT sessions_staff_id_fkey REFERENCES staff(id);

-- Old sessions with no name keep the name they displayed before #48.
UPDATE sessions SET "therapistName" = 'د. عبدالرحمن التركي' WHERE "therapistName" = '';
