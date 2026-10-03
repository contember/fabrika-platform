ALTER TABLE oauth_requests ADD COLUMN client_hash TEXT;
CREATE INDEX idx_oauth_requests_browser ON oauth_requests(browser_hash);
CREATE INDEX idx_oauth_requests_client ON oauth_requests(client_hash);
CREATE TABLE oauth_admission_lock (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	witness TEXT NOT NULL
);
INSERT INTO oauth_admission_lock (id, witness) VALUES (1, 'initial');
ALTER TABLE iam_delegations ADD COLUMN source_kind TEXT;
ALTER TABLE iam_delegations ADD COLUMN source_id TEXT;
ALTER TABLE iam_delegations ADD COLUMN coordinate_digest TEXT;
CREATE UNIQUE INDEX idx_iam_delegation_operation ON iam_delegations(source_kind, source_id, source_app, request_id);
CREATE TABLE iam_delegation_mints (
	jti TEXT PRIMARY KEY,
	delegation_id TEXT NOT NULL REFERENCES iam_delegations(id),
	provenance TEXT NOT NULL,
	grant_ids TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
