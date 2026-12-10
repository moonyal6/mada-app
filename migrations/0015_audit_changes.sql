-- Record clinical changes (#112, 112a).
--
-- Two CHECK constraints of audit_events (0014) are replaced under their own
-- names. No table, column, index, grant, policy or function changes, and no
-- row is written here.
--
-- Six kinds join the two opens. Each is one row written in the transaction
-- of the change it records, naming the signed-in account:
--   patient_created    createPatient: a patient is created.
--   diagnosis_changed  patchSession: the stored approved diagnosis differs
--                      after the save from before it.
--   report_changed     patchSession: the stored report differs.
--   report_sealed      patchSession: the report is sealed, or its seal's date
--                      changes while sealed.
--   report_unsealed    patchSession: a sealed report's seal is cleared.
--   session_finished   finishSession: a draft session becomes final.
-- The three functions are in lib/server/db.ts. A row holds who, which
-- patient, which session, what kind and when: no old or new value. A
-- session's kinds carry the session; patient_created, like patient_opened,
-- carries none, which is what the second constraint now says.
--
-- Nothing from before this migration is backfilled: a change that wasn't
-- recorded can't be invented. Every existing row is an open and satisfies
-- both new constraints, so ALTER TABLE validates them as it adds them.
--
-- The grant and the policy are 0014's, untouched: mada_app may only INSERT,
-- under the clinic's row-level security, and still can't read, change or
-- remove a row.
--
-- No guard block, as in 0014: this migration creates no function and reads
-- no row in a statement of its own, so nothing here depends on which rows the
-- role that runs it (DATABASE_OWNER_URL) can see. It applies under a
-- BYPASSRLS role that isn't a superuser, which is the least 0008's guard
-- lets through.

ALTER TABLE audit_events
  DROP CONSTRAINT audit_events_kind_check,
  DROP CONSTRAINT audit_events_session_check,
  ADD CONSTRAINT audit_events_kind_check CHECK (kind IN ('patient_opened', 'session_opened', 'patient_created', 'diagnosis_changed', 'report_changed', 'report_sealed', 'report_unsealed', 'session_finished')),
  ADD CONSTRAINT audit_events_session_check CHECK ((kind IN ('patient_opened', 'patient_created')) = (session_id IS NULL));
