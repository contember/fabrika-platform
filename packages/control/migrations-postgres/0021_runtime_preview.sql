CREATE TABLE runtime_allocation_admissions (
	operation_id TEXT PRIMARY KEY,
	binding_id TEXT NOT NULL,
	project_id TEXT NOT NULL,
	revision_id TEXT NOT NULL,
	identity_json TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('reserved', 'claimed', 'completed')),
	worker_id TEXT,
	UNIQUE (binding_id, project_id, revision_id)
);
