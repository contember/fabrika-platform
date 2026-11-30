-- The open pull requests of a connection's repositories, as its `pull_request` deliveries left them (the spec
-- `docs/specs/access-diff-as-a-github-check.md`, slice 5): opened, synchronize, reopened and a base edit write the row,
-- closed deletes it. After an environment publishes, Control queues the access check again for the newest of them, so
-- the App needs no pull request permission. A pull request opened before this table is known from its next delivery.
CREATE TABLE open_pull_requests (
	connection_id   TEXT NOT NULL REFERENCES github_source_connections_keyed(connection_id) ON DELETE CASCADE,
	repo_url        TEXT NOT NULL,
	pull_number     INTEGER NOT NULL CHECK (pull_number > 0),
	installation_id INTEGER NOT NULL CHECK (installation_id > 0),
	head_sha        TEXT NOT NULL,
	base_ref        TEXT NOT NULL,
	updated_at      INTEGER NOT NULL,
	PRIMARY KEY (connection_id, repo_url, pull_number)
);

CREATE INDEX idx_open_pull_requests_recent ON open_pull_requests(connection_id, repo_url, updated_at);
