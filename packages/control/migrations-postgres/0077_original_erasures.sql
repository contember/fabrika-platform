-- The erasure of what a move into the data jurisdiction left outside it (ADR-0113 §5): the original objects, then the old
-- files bucket, deleted for good by the maintenance pass. `plan` is the JSON a person approved by its `digest`; `objects`
-- and `bucket` are the two steps, the second recorded before the bucket's first deletion. A record of its own and no data
-- operation, because the environment serves and deploys meanwhile. It goes with its environment: an approval
-- does not hold for a later environment of the same name.
CREATE TABLE app_env_original_erasures (
	id            TEXT PRIMARY KEY,
	app_id        TEXT NOT NULL,
	env           TEXT NOT NULL,
	operation_id  TEXT NOT NULL,
	plan          TEXT NOT NULL,
	digest        TEXT NOT NULL,
	step          TEXT NOT NULL DEFAULT 'objects' CHECK (step IN ('objects', 'bucket')),
	state         TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'succeeded', 'failed')),
	error_code    TEXT,
	waiting_code  TEXT,
	files_deleted INTEGER NOT NULL DEFAULT 0,
	actor         TEXT NOT NULL,
	created_at    INTEGER NOT NULL,
	updated_at    INTEGER NOT NULL,
	finished_at   INTEGER,
	FOREIGN KEY (operation_id, app_id, env) REFERENCES app_env_data_operations(id, app_id, env) ON DELETE CASCADE,
	FOREIGN KEY (app_id, env) REFERENCES app_envs(app_id, env) ON DELETE CASCADE
);
CREATE UNIQUE INDEX idx_original_erasures_running ON app_env_original_erasures(app_id, env) WHERE state = 'running';
CREATE INDEX idx_original_erasures_operation ON app_env_original_erasures(operation_id, app_id, env);
