-- Who opened a patient's data (#111, 111a).
--
-- One new table. No column, grant or policy of another table changes, no
-- function is created or replaced, and no row is written here.
--
-- audit_events is an append-only record: one row per open, with the clinic,
-- the signed-in account, the patient, the kind, the session (for a session
-- open) and the time. The account is a member of the row's clinic, and the
-- patient and the session belong to it (the three composite foreign keys).
-- Nothing from before this migration is backfilled: an open that wasn't
-- recorded can't be invented.
--
-- Only openPatient, openSession and openSessionList in lib/server/db.ts write
-- it, each in the transaction that reads what it hands over, acting for the
-- account's clinic. The account is the request's sign-in, never a value the
-- request sent. The time is the insert's own clock_timestamp(): the column
-- has no default.
--
-- mada_app may only INSERT, under the clinic's row-level security: no SELECT,
-- UPDATE, DELETE or TRUNCATE, so the app can add to the history and can't
-- read, change or remove it. The id is an identity column, which needs no
-- sequence grant. Nothing restrains the role that runs migrations.
--
-- No guard block, unlike 0008, 0010 and 0011: this migration creates no
-- function and reads no row, so it doesn't matter whether the role that runs
-- it (DATABASE_OWNER_URL) can see rows under row-level security.

CREATE TABLE audit_events(
  id bigint GENERATED ALWAYS AS IDENTITY CONSTRAINT audit_events_pkey PRIMARY KEY,
  clinic_id text NOT NULL,
  staff_id text NOT NULL,
  patient_id text NOT NULL,
  kind text NOT NULL,
  session_id text,
  at timestamptz NOT NULL,
  CONSTRAINT audit_events_staff_fkey FOREIGN KEY (staff_id, clinic_id) REFERENCES memberships(staff_id, clinic_id),
  CONSTRAINT audit_events_patient_fkey FOREIGN KEY (patient_id, clinic_id) REFERENCES patients(id, clinic_id),
  CONSTRAINT audit_events_session_fkey FOREIGN KEY (session_id, clinic_id) REFERENCES sessions(id, clinic_id),
  CONSTRAINT audit_events_kind_check CHECK (kind IN ('patient_opened', 'session_opened')),
  CONSTRAINT audit_events_session_check CHECK ((kind = 'session_opened') = (session_id IS NOT NULL))
);
GRANT INSERT ON audit_events TO mada_app;
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY clinic_isolation ON audit_events FOR ALL
  USING (clinic_id = current_setting('app.clinic_id', true))
  WITH CHECK (clinic_id = current_setting('app.clinic_id', true));
