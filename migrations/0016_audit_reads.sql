-- Owner sees who accessed a patient's record (#113, 113a).
--
-- Two CHECK constraints of audit_events (0014, 0015) are replaced under their
-- own names, one index is added, and mada_app may now SELECT. No table,
-- column, policy, trigger or function changes, and no row is written here.
--
-- One kind joins the eight: audit_opened, written by openPatientAudit in
-- lib/server/db.ts each time the clinic's owner opens a patient's record of
-- who opened and changed it. Like patient_opened it carries no session,
-- which is what the second constraint now says.
--
-- The SELECT grant lets the app role read its own clinic's rows: the policy
-- is 0014's, untouched, so row-level security still limits every read to the
-- request's clinic. openPatientAudit is the only reader, and the owner check
-- is in its route. Rows stay append-only: mada_app still can't change or
-- remove one. The index serves the per-patient read and the patient foreign
-- key's checks.
--
-- Nothing from before this migration is backfilled: a view that wasn't
-- recorded can't be invented. Every existing row is of one of the eight
-- kinds and satisfies both new constraints, so ALTER TABLE validates them as
-- it adds them.
--
-- No guard block, as in 0014 and 0015: this migration creates no function
-- and reads no row in a statement of its own, so nothing here depends on
-- which rows the role that runs it (DATABASE_OWNER_URL) can see. It applies
-- under a BYPASSRLS role that isn't a superuser, which is the least 0008's
-- guard lets through.

ALTER TABLE audit_events
  DROP CONSTRAINT audit_events_kind_check,
  DROP CONSTRAINT audit_events_session_check,
  ADD CONSTRAINT audit_events_kind_check CHECK (kind IN ('patient_opened', 'session_opened', 'patient_created', 'diagnosis_changed', 'report_changed', 'report_sealed', 'report_unsealed', 'session_finished', 'audit_opened')),
  ADD CONSTRAINT audit_events_session_check CHECK ((kind IN ('patient_opened', 'patient_created', 'audit_opened')) = (session_id IS NULL));
CREATE INDEX audit_events_patient_idx ON audit_events(patient_id, clinic_id, at);
GRANT SELECT ON audit_events TO mada_app;
