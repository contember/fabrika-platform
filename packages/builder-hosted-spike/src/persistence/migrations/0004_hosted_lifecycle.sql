CREATE TABLE builder_hosted_operations (
	id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES builder_projects(id), revision_id TEXT NOT NULL REFERENCES builder_revisions(id),
	actor TEXT NOT NULL, idempotency_key TEXT NOT NULL, input_hash TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('preview', 'publication', 'decision', 'publish', 'pull-request', 'merge', 'deploy')),
	status TEXT NOT NULL CHECK (status IN ('accepted', 'preparing', 'admitted', 'unknown', 'completed', 'failed', 'cancelled')),
	document TEXT NOT NULL, UNIQUE (actor, idempotency_key)
);
CREATE INDEX builder_hosted_operations_project ON builder_hosted_operations (project_id, id);
CREATE TABLE builder_hosted_previews (
	project_id TEXT PRIMARY KEY REFERENCES builder_projects(id), version INTEGER NOT NULL,
	operation_id TEXT REFERENCES builder_hosted_operations(id)
);
CREATE TABLE builder_hosted_delegations (
	id TEXT PRIMARY KEY, actor TEXT NOT NULL, binding_id TEXT NOT NULL, publication_operation_id TEXT NOT NULL, consent_hash TEXT NOT NULL,
	purpose TEXT NOT NULL CHECK (purpose IN ('mutation', 'observer')), generation INTEGER NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('admitted', 'ready', 'unknown', 'expired')), delegation_id TEXT, expires_at INTEGER, request TEXT NOT NULL,
	UNIQUE (actor, binding_id, publication_operation_id, purpose, generation)
);
