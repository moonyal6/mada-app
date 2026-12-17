-- Owner exports all clinic data (#132, 132a).
--
-- Two CHECK constraints of audit_events (0014, 0015, 0016) are replaced under
-- their own names. No table, column, grant, policy, index, trigger or function
-- changes, and no row is written here.
--
-- One kind joins the nine: clinic_exported, written by exportClinic in
-- lib/server/db.ts once per patient of the clinic each time its owner
-- downloads the clinic's data. Like patient_opened it carries no session,
-- which is what the second constraint now says.
--
-- Nothing from before this migration is backfilled. Every existing row is of
-- one of the nine kinds and satisfies both new constraints, so ALTER TABLE
-- validates them as it adds them.
--
-- No guard block, as in 0014 to 0016: this migration creates no function and
-- reads no row in a statement of its own, so nothing here depends on which
-- rows the role that runs it (DATABASE_OWNER_URL) can see. It applies under a
-- BYPASSRLS role that isn't a superuser, which is the least 0008's guard lets
-- through.

ALTER TABLE audit_events
  DROP CONSTRAINT audit_events_kind_check,
  DROP CONSTRAINT audit_events_session_check,
  ADD CONSTRAINT audit_events_kind_check CHECK (kind IN ('patient_opened', 'session_opened', 'patient_created', 'diagnosis_changed', 'report_changed', 'report_sealed', 'report_unsealed', 'session_finished', 'audit_opened', 'clinic_exported')),
  ADD CONSTRAINT audit_events_session_check CHECK ((kind IN ('patient_opened', 'patient_created', 'audit_opened', 'clinic_exported')) = (session_id IS NULL));
