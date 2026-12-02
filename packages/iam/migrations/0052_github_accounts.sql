-- A person's linked GitHub account, whose review may count as approval evidence (ADR-0083). SQLite/D1 dialect;
-- `../migrations-postgres/0052_github_accounts.sql` states the same outcome.
--
-- Control proves the account through its GitHub App's user authorization and writes the link with the provisioning key.
-- `github_user_id` is GitHub's numeric user id (a login can be renamed; BIGINT on Postgres, which the driver may answer
-- as text). One account links to at most one principal and a principal has at most one; `login` is as of `linked_at`.
CREATE TABLE github_accounts (
	principal_id   TEXT PRIMARY KEY REFERENCES principals(id) ON DELETE CASCADE,
	github_user_id INTEGER NOT NULL,
	login          TEXT NOT NULL,
	linked_at      INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_github_accounts_user ON github_accounts(github_user_id);
