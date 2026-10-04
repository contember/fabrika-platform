ALTER TABLE iam_delegations ADD COLUMN source_permissions TEXT NULL;

CREATE TABLE iam_data_authority_lock (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	witness TEXT NOT NULL
);
INSERT INTO iam_data_authority_lock (id, witness) VALUES (1, 'initial');
CREATE TABLE iam_data_authority_operations (
	registration_id TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('invocation', 'dispatch')),
	operation_key TEXT NOT NULL,
	authority_id TEXT NOT NULL,
	input_digest TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	PRIMARY KEY (registration_id, kind, operation_key)
);
CREATE TABLE iam_data_authorities (
	id TEXT PRIMARY KEY,
	registration_id TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('invocation', 'dispatch')),
	parent_id TEXT,
	target_json TEXT NOT NULL,
	source_json TEXT NOT NULL,
	permissions_json TEXT NOT NULL,
	grant_ids_json TEXT NOT NULL,
	witnesses_json TEXT NOT NULL,
	generation TEXT NOT NULL,
	effect_json TEXT,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	revoked_at INTEGER
);
CREATE INDEX idx_iam_data_authority_registration ON iam_data_authorities(registration_id, expires_at);
CREATE INDEX idx_iam_data_authority_parent ON iam_data_authorities(parent_id, expires_at);
CREATE TABLE iam_data_authority_refs (
	ref_hash TEXT PRIMARY KEY,
	authority_id TEXT NOT NULL REFERENCES iam_data_authorities(id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
CREATE INDEX idx_iam_data_authority_refs_owner ON iam_data_authority_refs(authority_id);
