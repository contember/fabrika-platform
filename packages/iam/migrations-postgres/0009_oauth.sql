CREATE TABLE oauth_requests (
	id TEXT PRIMARY KEY,
	browser_hash TEXT NOT NULL,
	csrf_hash TEXT NOT NULL,
	request_json TEXT NOT NULL,
	session_id TEXT,
	consent_json TEXT,
	expires_at INTEGER NOT NULL,
	claim_id TEXT UNIQUE
);
CREATE TABLE oauth_grants (
	id TEXT PRIMARY KEY,
	principal_id TEXT NOT NULL REFERENCES principals(id),
	-- Session rows are pruned; their identity remains in the consent audit, and use rechecks the live row.
	session_id TEXT NOT NULL,
	client_id TEXT NOT NULL,
	app TEXT NOT NULL,
	resource TEXT NOT NULL,
	scopes TEXT NOT NULL,
	permissions TEXT NOT NULL,
	delegation_targets TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	revoked_at INTEGER
);
CREATE INDEX idx_oauth_grants_owner ON oauth_grants(principal_id, id);
CREATE TABLE oauth_codes (
	token_hash TEXT PRIMARY KEY,
	grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
	redirect_uri TEXT NOT NULL,
	challenge TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	claim_id TEXT UNIQUE
);
CREATE TABLE oauth_families (
	id TEXT PRIMARY KEY,
	grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
	revoked_at INTEGER
);
CREATE TABLE oauth_refresh_tokens (
	token_hash TEXT PRIMARY KEY,
	family_id TEXT NOT NULL REFERENCES oauth_families(id),
	expires_at INTEGER NOT NULL,
	claim_id TEXT UNIQUE
);
CREATE TABLE iam_delegations (
	id TEXT PRIMARY KEY,
	principal_id TEXT NOT NULL REFERENCES principals(id),
	source_app TEXT NOT NULL,
	target_app TEXT NOT NULL,
	resource TEXT NOT NULL,
	provenance TEXT NOT NULL,
	permissions TEXT NOT NULL,
	targets TEXT NOT NULL,
	grant_ids TEXT NOT NULL,
	request_id TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);
