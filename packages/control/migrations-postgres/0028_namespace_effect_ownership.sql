CREATE TABLE namespace_effect_ownership (
	namespace_id TEXT PRIMARY KEY REFERENCES deployment_namespaces(id) ON DELETE RESTRICT,
	writer TEXT NOT NULL CHECK (writer IN ('ordinary', 'runtime')),
	generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
	operation_id TEXT,
	invocation_holder TEXT NOT NULL
);

CREATE TABLE namespace_resource_ownership (
	provider TEXT NOT NULL,
	resource_kind TEXT NOT NULL,
	resource_id TEXT NOT NULL,
	namespace_id TEXT NOT NULL REFERENCES namespace_effect_ownership(namespace_id) ON DELETE RESTRICT,
	PRIMARY KEY (provider, resource_kind, resource_id)
);
