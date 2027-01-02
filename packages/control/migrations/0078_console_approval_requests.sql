-- ADR-0083 §8, ADR-0113 §5: a request a person made in the console (`requester_credential` `console`), for a kind nobody
-- carries out directly (`everyoneAsks`). SQLite cannot change a CHECK, so the table is rebuilt; nothing references it.
CREATE TABLE approval_requests_rebuilt (
	id                     TEXT PRIMARY KEY,
	kind                   TEXT NOT NULL,
	input_json             TEXT NOT NULL,
	input_digest           TEXT NOT NULL,
	app_id                 TEXT NOT NULL,
	env                    TEXT NOT NULL,
	category               TEXT NOT NULL,
	requester_id           TEXT NOT NULL,
	requester_type         TEXT NOT NULL,
	requester_label        TEXT NOT NULL,
	requester_credential   TEXT NOT NULL CHECK (requester_credential IN ('oauth', 'key', 'console')),
	requester_client_id    TEXT,
	requester_grant_id     TEXT,
	requester_issuer_id    TEXT,
	before_json            TEXT NOT NULL,
	before_digest          TEXT NOT NULL,
	state                  TEXT NOT NULL CHECK (
		state IN ('pending', 'approved', 'rejected', 'expired', 'executing', 'executed', 'failed', 'unknown', 'stale')
	),
	partial_approver_id    TEXT,
	partial_approver_label TEXT,
	partial_approved_at    INTEGER,
	partial_step_up_credential_id TEXT,
	partial_step_up_at     INTEGER,
	decision_id            TEXT,
	decided_by_id          TEXT,
	decided_by_label       TEXT,
	decided_at             INTEGER,
	decided_step_up_credential_id TEXT,
	decided_step_up_at     INTEGER,
	operation_id           TEXT UNIQUE,
	result_json            TEXT,
	error                  TEXT,
	deadline               INTEGER NOT NULL,
	created_at             INTEGER NOT NULL,
	updated_at             INTEGER NOT NULL
);
INSERT INTO approval_requests_rebuilt (id, kind, input_json, input_digest, app_id, env, category, requester_id, requester_type, requester_label, requester_credential, requester_client_id, requester_grant_id, requester_issuer_id, before_json, before_digest, state, partial_approver_id, partial_approver_label, partial_approved_at, partial_step_up_credential_id, partial_step_up_at, decision_id, decided_by_id, decided_by_label, decided_at, decided_step_up_credential_id, decided_step_up_at, operation_id, result_json, error, deadline, created_at, updated_at)
	SELECT id, kind, input_json, input_digest, app_id, env, category, requester_id, requester_type, requester_label, requester_credential, requester_client_id, requester_grant_id, requester_issuer_id, before_json, before_digest, state, partial_approver_id, partial_approver_label, partial_approved_at, partial_step_up_credential_id, partial_step_up_at, decision_id, decided_by_id, decided_by_label, decided_at, decided_step_up_credential_id, decided_step_up_at, operation_id, result_json, error, deadline, created_at, updated_at FROM approval_requests;
DROP TABLE approval_requests;
ALTER TABLE approval_requests_rebuilt RENAME TO approval_requests;
CREATE INDEX idx_approval_requests_state ON approval_requests(state, deadline);
CREATE INDEX idx_approval_requests_env ON approval_requests(app_id, env, id);
