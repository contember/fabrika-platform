CREATE TABLE builder_project_bindings (
	project_id TEXT PRIMARY KEY REFERENCES builder_projects(id),
	binding_id TEXT NOT NULL UNIQUE,
	organization_id TEXT NOT NULL,
	created_by TEXT NOT NULL,
	app_id TEXT NOT NULL,
	environment TEXT NOT NULL,
	document TEXT NOT NULL,
	UNIQUE (app_id, environment)
);
CREATE TABLE builder_project_creations (
	actor TEXT NOT NULL,
	idempotency_key TEXT NOT NULL,
	input_hash TEXT NOT NULL,
	project_id TEXT NOT NULL UNIQUE REFERENCES builder_projects(id),
	PRIMARY KEY (actor, idempotency_key)
);
