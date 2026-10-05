CREATE TABLE git_workspaces (
	id TEXT PRIMARY KEY,
	binding_id TEXT NOT NULL UNIQUE,
	owner_id TEXT NOT NULL,
	app_id TEXT NOT NULL,
	env TEXT NOT NULL,
	namespace_id TEXT NOT NULL UNIQUE,
	metadata_json TEXT NOT NULL,
	registration_sha256 TEXT NOT NULL,
	UNIQUE (app_id, env)
);
CREATE TABLE git_workspace_operations (
	operation_id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL REFERENCES git_workspaces(id) ON DELETE RESTRICT,
	input_sha256 TEXT NOT NULL,
	authority_json TEXT NOT NULL,
	kind TEXT NOT NULL,
	run_id TEXT UNIQUE,
	state TEXT NOT NULL,
	result_json TEXT NOT NULL
);
CREATE UNIQUE INDEX git_workspace_active_operation ON git_workspace_operations(workspace_id)
WHERE state IN ('pending', 'running', 'indeterminate');
