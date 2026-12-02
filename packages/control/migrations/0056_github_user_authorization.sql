-- A person links their GitHub account through a source connection's GitHub App user authorization (ADR-0083: a GitHub
-- review of a linked person counts as plan evidence). IAM keeps the link; Control keeps what proving it takes.
--
-- `github_user_authorizations`: a connection's App client id and the vault ref of its client secret, which GitHub hands
-- over in the manifest exchange or its operator generates in the App's settings. A connection without a row links nobody.
-- No foreign key: the manifest exchange writes the row before the setup publishes its connection under the same id, and
-- a row whose connection does not exist is never read.
CREATE TABLE github_user_authorizations (
	connection_id TEXT PRIMARY KEY,
	client_id     TEXT NOT NULL,
	secret_ref    TEXT NOT NULL,
	set_by        TEXT NOT NULL,
	set_at        INTEGER NOT NULL
);

-- One started link: single-use (consumed by a DELETE before GitHub is asked), short-lived, bound to the person whose
-- console session started it. Only the SHA-256 of the `state` GitHub returns is kept; `code_verifier` is the PKCE secret.
CREATE TABLE github_account_link_states (
	state_hash    TEXT PRIMARY KEY,
	principal_id  TEXT NOT NULL,
	connection_id TEXT NOT NULL REFERENCES github_source_connections_keyed(connection_id) ON DELETE CASCADE,
	code_verifier TEXT NOT NULL,
	created_at    INTEGER NOT NULL,
	expires_at    INTEGER NOT NULL
);

CREATE INDEX idx_github_account_link_states_principal ON github_account_link_states(principal_id);
