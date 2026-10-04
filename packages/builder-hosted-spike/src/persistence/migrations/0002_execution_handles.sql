ALTER TABLE builder_operations ADD COLUMN execution_claim_token TEXT;
CREATE TABLE builder_execution_attempts (
	attempt_id TEXT PRIMARY KEY,
	operation_id TEXT NOT NULL REFERENCES builder_operations(id),
	fence INTEGER NOT NULL,
	holder TEXT NOT NULL,
	installation_id TEXT NOT NULL,
	execution_target TEXT NOT NULL,
	handle TEXT,
	stopped INTEGER NOT NULL CHECK (stopped IN (0, 1)),
	identity TEXT NOT NULL,
	artifact_id TEXT REFERENCES builder_artifacts(id),
	artifact_content TEXT,
	check_failed INTEGER NOT NULL DEFAULT 0 CHECK (check_failed IN (0, 1)),
	UNIQUE (operation_id, fence)
);
CREATE INDEX builder_execution_recovery ON builder_execution_attempts (installation_id, operation_id, fence);
CREATE UNIQUE INDEX builder_execution_handle_owner ON builder_execution_attempts (handle) WHERE handle IS NOT NULL;
