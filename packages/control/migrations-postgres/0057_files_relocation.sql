-- The files bucket relocation (ADR-0070 §12). A `relocate` data operation creates the environment's files bucket at the
-- installation's location hint, scans, freezes, copies and verifies the old one into it, points the deploy at it,
-- confirms the binding, seals the old bucket and opens again; its kind and steps are added.
ALTER TABLE app_env_data_operations DROP CONSTRAINT app_env_data_operations_kind_check;
ALTER TABLE app_env_data_operations ADD CONSTRAINT app_env_data_operations_kind_check CHECK (
	kind IN ('maintenance', 'backup', 'migrate', 'recovery', 'restore', 'relocate')
);
ALTER TABLE app_env_data_operations DROP CONSTRAINT app_env_data_operations_step_check;
ALTER TABLE app_env_data_operations ADD CONSTRAINT app_env_data_operations_step_check CHECK (step IN (
	'reconcile', 'restrict', 'backup', 'verify', 'deploy', 'migrate', 'resume', 'open',
	'list', 'import', 'promote', 'point', 'serve', 'rewind', 'check', 'revert',
	'create', 'scan', 'copy', 'confirm', 'seal'
));

-- The status and storage error code of a files request the storage refused for good (ADR-0070 §12); NULL while none was.
ALTER TABLE app_env_data_operations ADD COLUMN files_refusal_status INTEGER CHECK (files_refusal_status BETWEEN 400 AND 499);
ALTER TABLE app_env_data_operations ADD COLUMN files_refusal_code TEXT;

-- The location the environment's files bucket was moved to (ADR-0070 §12): every deploy binds the bucket named for it.
-- NULL, as for every environment before this migration, binds the bucket the environment was created with. Only a
-- relocation moves it, in the write that advances its step, fenced on the environment's deploy lease.
ALTER TABLE app_env_application_objects ADD COLUMN files_location TEXT;

-- One relocation's own record, beside its `relocate` data operation: the bucket it moves from (its location, NULL for
-- the one the environment was created with) and the one it creates at the installation's hint, the progress of its
-- scan, copy and verify (`cursor`, JSON naming its step), the one key a verify copied again, the run of its deploy and
-- whether that deploy's provider confirmed the old version replaced, and the code it fails with once the environment
-- is open again on the old bucket. It holds bucket names and object keys, never object content.
CREATE TABLE app_env_relocations (
	operation_id     TEXT PRIMARY KEY,
	app_id           TEXT NOT NULL,
	env              TEXT NOT NULL,
	source_bucket    TEXT NOT NULL,
	source_location  TEXT,
	target_bucket    TEXT NOT NULL,
	target_location  TEXT NOT NULL,
	cursor           TEXT,
	retried_key      TEXT,
	point_run_id     TEXT,
	replaced_running INTEGER NOT NULL DEFAULT 0 CHECK (replaced_running IN (0, 1)),
	failure          TEXT,
	created_at       INTEGER NOT NULL,
	FOREIGN KEY (operation_id, app_id, env) REFERENCES app_env_data_operations(id, app_id, env) ON DELETE CASCADE
);
