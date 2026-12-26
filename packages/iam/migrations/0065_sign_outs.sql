-- An application signs one of its people out of the whole installation (ADR-0104 §6). SQLite/D1 dialect;
-- `../migrations-postgres/0065_sign_outs.sql` states the same outcome.
--
-- The schema reconcile writes both columns: `sign_out` is the action whose global holder may sign another person out
-- (`members.signOut`), NULL when nobody may; `finishes_sign_outs` marks the job that asks again for a request IAM did
-- not answer, and an application without one signs nobody out.
ALTER TABLE app_members ADD COLUMN sign_out TEXT;
ALTER TABLE app_workloads ADD COLUMN finishes_sign_outs INTEGER NOT NULL DEFAULT 0;

-- A request that ended the person's sessions, under the application's own id of it, so a repeat answers the same time
-- and ends nothing again. Kept 30 days, longer than a request lives (7 days). Times are unix seconds: `requested_at` by
-- the application's clock, never ahead of IAM's, and `confirmed_at` by IAM's. `by_job` marks the request a job finished,
-- where IAM has only the application's word that `requested_by` asked.
CREATE TABLE app_sign_outs (
	app          TEXT NOT NULL,
	request_id   TEXT NOT NULL,
	principal_id TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
	requested_by TEXT NOT NULL,
	requested_at INTEGER NOT NULL,
	confirmed_at INTEGER NOT NULL,
	by_job       INTEGER NOT NULL,
	PRIMARY KEY (app, request_id)
);
CREATE INDEX idx_app_sign_outs_person ON app_sign_outs(principal_id, confirmed_at);
CREATE INDEX idx_app_sign_outs_confirmed ON app_sign_outs(confirmed_at);
