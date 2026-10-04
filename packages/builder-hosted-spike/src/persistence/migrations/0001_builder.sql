CREATE TABLE builder_guards (id TEXT PRIMARY KEY, ok INTEGER NOT NULL CHECK (ok = 1));
CREATE TABLE builder_quota (
	id INTEGER PRIMARY KEY CHECK (id = 1), projects INTEGER NOT NULL,
	active_operations INTEGER NOT NULL, source_bytes BIGINT NOT NULL, artifact_bytes BIGINT NOT NULL, mutation_token TEXT,
	CHECK (projects >= 0 AND active_operations >= 0 AND source_bytes >= 0 AND artifact_bytes >= 0)
);
INSERT INTO builder_quota VALUES (1, 0, 0, 0, 0, NULL);
CREATE TABLE builder_projects (id TEXT PRIMARY KEY, current_revision TEXT NOT NULL, document TEXT NOT NULL);
CREATE TABLE builder_revisions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES builder_projects(id), document TEXT NOT NULL);
CREATE INDEX builder_revisions_project ON builder_revisions(project_id, id);
CREATE TABLE builder_reviews (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES builder_projects(id), revision_id TEXT NOT NULL REFERENCES builder_revisions(id), document TEXT NOT NULL);
CREATE INDEX builder_reviews_project ON builder_reviews(project_id, id);
CREATE TABLE builder_operations (
	id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES builder_projects(id), revision_id TEXT NOT NULL REFERENCES builder_revisions(id),
	kind TEXT NOT NULL CHECK (kind IN ('check', 'preview', 'staging')),
	actor TEXT NOT NULL, idempotency_key TEXT NOT NULL, input_hash TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'passed', 'failed', 'cancelled')),
	attempts INTEGER NOT NULL, fence INTEGER NOT NULL, holder TEXT, lease_until BIGINT NOT NULL,
	cancel_requested INTEGER NOT NULL, artifact_id TEXT, created_at TEXT NOT NULL, finished_at TEXT, message TEXT NOT NULL, terminal_token TEXT,
	UNIQUE (actor, idempotency_key)
);
CREATE INDEX builder_operations_project ON builder_operations(project_id, id);
CREATE INDEX builder_operations_revision ON builder_operations(project_id, revision_id, kind, id);
CREATE INDEX builder_operations_recovery ON builder_operations(status, lease_until, id);
CREATE TABLE builder_outbox (operation_id TEXT PRIMARY KEY REFERENCES builder_operations(id), next_dispatch BIGINT NOT NULL);
CREATE TABLE builder_attempts (
	operation_id TEXT NOT NULL REFERENCES builder_operations(id), fence INTEGER NOT NULL, holder TEXT NOT NULL,
	container TEXT NOT NULL UNIQUE, stopped INTEGER NOT NULL, PRIMARY KEY (operation_id, fence)
);
CREATE TABLE builder_artifacts (
	id TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES builder_operations(id), revision_id TEXT NOT NULL REFERENCES builder_revisions(id),
	bytes INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending', 'available', 'deleting')),
	document TEXT NOT NULL
);
CREATE INDEX builder_artifacts_state ON builder_artifacts(state, id);
CREATE TABLE builder_candidates (
	id TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES builder_operations(id), project_id TEXT NOT NULL REFERENCES builder_projects(id),
	kind TEXT NOT NULL, artifact_id TEXT REFERENCES builder_artifacts(id), container TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK (state IN ('pending', 'selected', 'stopped')),
	document TEXT NOT NULL
);
CREATE INDEX builder_candidates_project ON builder_candidates(project_id, kind, id);
CREATE TABLE builder_selections (
	project_id TEXT NOT NULL REFERENCES builder_projects(id), kind TEXT NOT NULL,
	version INTEGER NOT NULL, candidate_id TEXT REFERENCES builder_candidates(id),
	PRIMARY KEY (project_id, kind)
);
CREATE TABLE builder_deploy_locks (lock_key TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at BIGINT NOT NULL);
CREATE TABLE builder_policy_evidence (id TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES builder_operations(id), fence INTEGER NOT NULL, document TEXT NOT NULL);
