-- What a session records about its sign-in: any method, when it was last used, and which browser holds it (ADR-0102).
-- SQLite/D1 dialect; `../migrations-postgres/0059_sessions_method.sql` states the same outcome.
--
-- The CHECK no longer lists the methods. The type `AuthenticationMethod` and `sessionUsable` decide them, and
-- `sessionUsable` refuses a method it does not know, so an older release refuses a newer release's session. The next
-- method therefore needs no rebuild. What stays checked is the shape: only a sign-in through an identity provider and the local
-- development login carry a subject, and only a terminal's carries a terminal.
--
-- `last_used_at` is when an application last asked for a token of the session, at most once a day, `client_label` the
-- browser's family and system, `client_country` the country its request came from where the platform knows it, and
-- `ephemeral` a sign-in on somebody else's computer. All are empty on every session from before this file.
--
-- SQLite cannot change a CHECK, so `sessions` is rebuilt with every row copied as it is, as in 0023. Dropping a table
-- deletes its rows first, and that delete cascades, so the rows of every table that references `sessions` or
-- `oauth_grants` are kept aside and restored: `auth_codes`, `oauth_grants`, `oauth_device_authorizations`,
-- `oauth_codes` and `oauth_refresh_tokens`. The rebuilt table names itself as the parent of a child session, and the
-- rename carries that reference over. Logins are copied before the children that reference them.
CREATE TABLE oauth_codes_kept AS SELECT * FROM oauth_codes;
CREATE TABLE oauth_refresh_tokens_kept AS SELECT * FROM oauth_refresh_tokens;
CREATE TABLE oauth_device_authorizations_kept AS SELECT * FROM oauth_device_authorizations;
CREATE TABLE oauth_grants_kept AS SELECT * FROM oauth_grants;
CREATE TABLE auth_codes_kept AS SELECT * FROM auth_codes;
DROP TABLE oauth_codes;
DROP TABLE oauth_refresh_tokens;
DROP TABLE oauth_device_authorizations;
DROP TABLE oauth_grants;
DROP TABLE auth_codes;

CREATE TABLE sessions_rebuilt (
	id                    TEXT NOT NULL PRIMARY KEY,
	token_hash            TEXT NOT NULL UNIQUE,
	principal_id          TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
	idp_sub               TEXT,
	email                 TEXT,
	authentication_method TEXT NOT NULL,
	created_at            INTEGER NOT NULL,
	expires_at            INTEGER NOT NULL,
	revoked_at            INTEGER,
	app                   TEXT,
	parent_session_id     TEXT REFERENCES sessions_rebuilt(id) ON DELETE CASCADE,
	terminal_id           TEXT REFERENCES terminals(principal_id) ON DELETE CASCADE,
	asserted_by           TEXT,
	terminal_generation   INTEGER,
	last_used_at          INTEGER,
	client_label          TEXT,
	client_country        TEXT,
	ephemeral             INTEGER NOT NULL DEFAULT 0 CHECK (ephemeral IN (0, 1)),
	CHECK ((authentication_method IN ('oidc', 'local_dev')) = (idp_sub IS NOT NULL)),
	CHECK (
		(authentication_method = 'terminal_assertion' AND terminal_id IS NOT NULL AND asserted_by IS NOT NULL)
		OR (authentication_method <> 'terminal_assertion' AND terminal_id IS NULL AND asserted_by IS NULL)
	)
);
INSERT INTO sessions_rebuilt (
	id, token_hash, principal_id, idp_sub, email, authentication_method, created_at, expires_at, revoked_at, app,
	parent_session_id, terminal_id, asserted_by, terminal_generation
)
SELECT id, token_hash, principal_id, idp_sub, email, authentication_method, created_at, expires_at, revoked_at, app,
	parent_session_id, terminal_id, asserted_by, terminal_generation
FROM sessions
ORDER BY parent_session_id IS NOT NULL;
DROP TABLE sessions;
ALTER TABLE sessions_rebuilt RENAME TO sessions;
CREATE INDEX idx_sessions_principal ON sessions(principal_id);
CREATE INDEX idx_sessions_expires ON sessions(expires_at);
CREATE INDEX idx_sessions_principal_method ON sessions(principal_id, authentication_method);
CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
CREATE INDEX idx_sessions_terminal ON sessions(terminal_id) WHERE terminal_id IS NOT NULL;
CREATE INDEX idx_sessions_revoked_at ON sessions(revoked_at) WHERE revoked_at IS NOT NULL;

CREATE TABLE auth_codes (
	id                TEXT PRIMARY KEY, -- UUIDv7, minted caller-side
	code_hash         TEXT NOT NULL UNIQUE, -- SHA-256, the plaintext lives in one redirect
	app               TEXT NOT NULL,
	parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	return_url        TEXT NOT NULL, -- carried server-side so redemption cannot be pointed elsewhere
	expires_at        INTEGER NOT NULL,
	consumed_at       INTEGER,
	created_at        INTEGER NOT NULL
);
INSERT INTO auth_codes (id, code_hash, app, parent_session_id, return_url, expires_at, consumed_at, created_at)
SELECT id, code_hash, app, parent_session_id, return_url, expires_at, consumed_at, created_at FROM auth_codes_kept;
DROP TABLE auth_codes_kept;
CREATE INDEX idx_auth_codes_expires ON auth_codes(expires_at);

CREATE TABLE oauth_grants (
	id                    TEXT PRIMARY KEY,
	principal_id          TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
	session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	client_id             TEXT NOT NULL,
	app                   TEXT NOT NULL,
	resource              TEXT NOT NULL,
	scopes                TEXT NOT NULL,
	created_at            INTEGER NOT NULL,
	expires_at            INTEGER NOT NULL,
	revoked_at            INTEGER,
	resources             TEXT,
	agent_label           TEXT CHECK (agent_label IS NULL OR length(agent_label) BETWEEN 1 AND 64),
	passkey_confirmed_at  INTEGER,
	passkey_credential_id TEXT
);
INSERT INTO oauth_grants (
	id, principal_id, session_id, client_id, app, resource, scopes, created_at, expires_at, revoked_at, resources,
	agent_label, passkey_confirmed_at, passkey_credential_id
)
SELECT id, principal_id, session_id, client_id, app, resource, scopes, created_at, expires_at, revoked_at, resources,
	agent_label, passkey_confirmed_at, passkey_credential_id
FROM oauth_grants_kept;
DROP TABLE oauth_grants_kept;
CREATE INDEX idx_oauth_grants_session ON oauth_grants(session_id);
CREATE INDEX idx_oauth_grants_principal ON oauth_grants(principal_id);
CREATE INDEX idx_oauth_grants_client ON oauth_grants(client_id);
CREATE INDEX idx_oauth_grants_revoked_at ON oauth_grants(revoked_at) WHERE revoked_at IS NOT NULL;

CREATE TABLE oauth_device_authorizations (
	device_code_hash           TEXT PRIMARY KEY,
	user_code_hash             TEXT NOT NULL UNIQUE,
	client_id                  TEXT NOT NULL,
	app                        TEXT NOT NULL,
	resources                  TEXT NOT NULL,
	scopes                     TEXT NOT NULL,
	interval_seconds           INTEGER NOT NULL,
	next_poll_at               INTEGER NOT NULL,
	created_at                 INTEGER NOT NULL,
	expires_at                 INTEGER NOT NULL,
	status                     TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'redeemed')),
	principal_id               TEXT REFERENCES principals(id) ON DELETE CASCADE,
	session_id                 TEXT REFERENCES sessions(id) ON DELETE CASCADE,
	grant_expires_at           INTEGER,
	grant_id                   TEXT,
	agent_label                TEXT CHECK (agent_label IS NULL OR length(agent_label) BETWEEN 1 AND 64),
	passkey_confirmed_at       INTEGER,
	passkey_credential_id      TEXT,
	requested_lifetime_seconds INTEGER
);
INSERT INTO oauth_device_authorizations (
	device_code_hash, user_code_hash, client_id, app, resources, scopes, interval_seconds, next_poll_at, created_at,
	expires_at, status, principal_id, session_id, grant_expires_at, grant_id, agent_label, passkey_confirmed_at,
	passkey_credential_id, requested_lifetime_seconds
)
SELECT device_code_hash, user_code_hash, client_id, app, resources, scopes, interval_seconds, next_poll_at, created_at,
	expires_at, status, principal_id, session_id, grant_expires_at, grant_id, agent_label, passkey_confirmed_at,
	passkey_credential_id, requested_lifetime_seconds
FROM oauth_device_authorizations_kept;
DROP TABLE oauth_device_authorizations_kept;
CREATE INDEX idx_oauth_device_authorizations_expires ON oauth_device_authorizations(expires_at);

CREATE TABLE oauth_codes (
	token_hash   TEXT PRIMARY KEY,
	grant_id     TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
	redirect_uri TEXT NOT NULL,
	challenge    TEXT NOT NULL,
	expires_at   INTEGER NOT NULL,
	used_at      INTEGER
);
INSERT INTO oauth_codes (token_hash, grant_id, redirect_uri, challenge, expires_at, used_at)
SELECT token_hash, grant_id, redirect_uri, challenge, expires_at, used_at FROM oauth_codes_kept;
DROP TABLE oauth_codes_kept;
CREATE INDEX idx_oauth_codes_grant ON oauth_codes(grant_id);
CREATE INDEX idx_oauth_codes_expires ON oauth_codes(expires_at);

CREATE TABLE oauth_refresh_tokens (
	token_hash TEXT PRIMARY KEY,
	grant_id   TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
	expires_at INTEGER NOT NULL,
	used_at    INTEGER
);
INSERT INTO oauth_refresh_tokens (token_hash, grant_id, expires_at, used_at)
SELECT token_hash, grant_id, expires_at, used_at FROM oauth_refresh_tokens_kept;
DROP TABLE oauth_refresh_tokens_kept;
CREATE INDEX idx_oauth_refresh_tokens_grant ON oauth_refresh_tokens(grant_id);
CREATE INDEX idx_oauth_refresh_tokens_expires ON oauth_refresh_tokens(expires_at);
