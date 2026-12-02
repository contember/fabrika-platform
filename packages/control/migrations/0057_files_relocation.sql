-- The files bucket relocation (ADR-0070 §12). A `relocate` data operation creates the environment's files bucket at the
-- installation's location hint, scans, freezes, copies and verifies the old one into it, points the deploy at it,
-- confirms the binding, seals the old bucket and opens again; its kind and steps are added, and the status and storage
-- error code of a files request refused for good (`files_refusal_*`, NULL while none was). SQLite cannot change a
-- CHECK, so `app_env_data_operations` is rebuilt as 0023 did. `app_env_backups`, `app_env_backup_parts` and
-- `app_env_restores` reference it: their rows are kept aside and restored, so dropping the old table cascades into
-- nothing. The rebuilt table references itself by its own name, which the rename carries over.
CREATE TABLE app_env_backup_parts_kept AS SELECT * FROM app_env_backup_parts;
CREATE TABLE app_env_backups_kept AS SELECT * FROM app_env_backups;
CREATE TABLE app_env_restores_kept AS SELECT * FROM app_env_restores;
DROP TABLE app_env_backup_parts;
DROP TABLE app_env_backups;
DROP TABLE app_env_restores;

CREATE TABLE app_env_data_operations_rebuilt (
	id          TEXT PRIMARY KEY,
	app_id      TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
	env         TEXT NOT NULL,
	kind        TEXT NOT NULL CHECK (kind IN ('maintenance', 'backup', 'migrate', 'recovery', 'restore', 'relocate')),
	step        TEXT NOT NULL CHECK (step IN (
		'reconcile', 'restrict', 'backup', 'verify', 'deploy', 'migrate', 'resume', 'open',
		'list', 'import', 'promote', 'point', 'serve', 'rewind', 'check', 'revert',
		'create', 'scan', 'copy', 'confirm', 'seal'
	)),
	target_mode TEXT NOT NULL CHECK (target_mode IN ('open', 'read-only', 'closed', 'inspect')),
	generation  INTEGER NOT NULL CHECK (generation > 0),
	state       TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed')),
	error_code  TEXT,
	actor       TEXT NOT NULL,
	created_at  INTEGER NOT NULL,
	updated_at  INTEGER NOT NULL,
	finished_at INTEGER,
	recovers_operation_id TEXT,
	resolution  TEXT CHECK (resolution IN ('resume', 'open')),
	run_id      TEXT,
	records_bookmark INTEGER NOT NULL DEFAULT 0 CHECK (records_bookmark IN (0, 1)),
	data_loss INTEGER NOT NULL DEFAULT 0 CHECK (data_loss IN (0, 1)),
	deadline_at INTEGER,
	revert_run_id TEXT,
	migration_failure TEXT CHECK (migration_failure IN ('rolled_back', 'committed', 'record_unwritable')),
	deployed INTEGER NOT NULL DEFAULT 0 CHECK (deployed IN (0, 1)),
	candidate_version TEXT,
	candidate_recovered INTEGER NOT NULL DEFAULT 0 CHECK (candidate_recovered IN (0, 1)),
	rewind_record TEXT,
	rewind_current TEXT,
	rewind_target TEXT,
	rewind_arms INTEGER NOT NULL DEFAULT 0 CHECK (rewind_arms >= 0),
	rewind_undo TEXT,
	rewind_verified INTEGER NOT NULL DEFAULT 0 CHECK (rewind_verified >= 0),
	rewind_outcome TEXT CHECK (rewind_outcome IN ('rewound', 'refused')),
	rewind_refusal TEXT,
	recovery_rollback INTEGER NOT NULL DEFAULT 0 CHECK (recovery_rollback IN (0, 1)),
	files_refusal_status INTEGER CHECK (files_refusal_status BETWEEN 400 AND 499),
	files_refusal_code TEXT,
	UNIQUE (id, app_id, env),
	FOREIGN KEY (recovers_operation_id, app_id, env) REFERENCES app_env_data_operations_rebuilt(id, app_id, env) ON DELETE CASCADE,
	CHECK (
		(kind = 'recovery' AND recovers_operation_id IS NOT NULL AND recovers_operation_id <> id AND resolution IS NOT NULL)
		OR (kind <> 'recovery' AND recovers_operation_id IS NULL AND resolution IS NULL)
	)
);
INSERT INTO app_env_data_operations_rebuilt (
	id, app_id, env, kind, step, target_mode, generation, state, error_code, actor, created_at, updated_at, finished_at,
	recovers_operation_id, resolution, run_id, records_bookmark, data_loss, deadline_at, revert_run_id, migration_failure,
	deployed, candidate_version, candidate_recovered, rewind_record, rewind_current, rewind_target, rewind_arms,
	rewind_undo, rewind_verified, rewind_outcome, rewind_refusal, recovery_rollback
)
SELECT
	id, app_id, env, kind, step, target_mode, generation, state, error_code, actor, created_at, updated_at, finished_at,
	recovers_operation_id, resolution, run_id, records_bookmark, data_loss, deadline_at, revert_run_id, migration_failure,
	deployed, candidate_version, candidate_recovered, rewind_record, rewind_current, rewind_target, rewind_arms,
	rewind_undo, rewind_verified, rewind_outcome, rewind_refusal, recovery_rollback
FROM app_env_data_operations;
DROP TABLE app_env_data_operations;
ALTER TABLE app_env_data_operations_rebuilt RENAME TO app_env_data_operations;
CREATE INDEX idx_app_env_data_operations_env ON app_env_data_operations(app_id, env, id);

CREATE TABLE app_env_backups (
	id               TEXT PRIMARY KEY,
	app_id           TEXT NOT NULL,
	env              TEXT NOT NULL,
	operation_id     TEXT NOT NULL UNIQUE,
	object           TEXT NOT NULL,
	dump_id          TEXT NOT NULL UNIQUE,
	state            TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed')),
	error_code       TEXT,
	created_at       INTEGER NOT NULL,
	finished_at      INTEGER,
	bookmark         TEXT,
	upload_id        TEXT,
	size_bytes       INTEGER,
	parts            INTEGER,
	tables           INTEGER,
	rehearsal        TEXT NOT NULL CHECK (rehearsal IN ('pending', 'passed', 'failed')),
	rehearsal_code   TEXT,
	rehearsal_step   TEXT CHECK (rehearsal_step IN ('part', 'link', 'verify', 'discard')),
	rehearsal_parts  INTEGER,
	rehearsal_cursor TEXT,
	pre_migration    INTEGER NOT NULL DEFAULT 0 CHECK (pre_migration IN (0, 1)),
	FOREIGN KEY (operation_id, app_id, env) REFERENCES app_env_data_operations(id, app_id, env) ON DELETE CASCADE,
	FOREIGN KEY (app_id, env) REFERENCES app_envs(app_id, env) ON DELETE CASCADE
);
INSERT INTO app_env_backups (
	id, app_id, env, operation_id, object, dump_id, state, error_code, created_at, finished_at, bookmark,
	upload_id, size_bytes, parts, tables, rehearsal, rehearsal_code, rehearsal_step, rehearsal_parts, rehearsal_cursor, pre_migration
)
SELECT
	id, app_id, env, operation_id, object, dump_id, state, error_code, created_at, finished_at, bookmark,
	upload_id, size_bytes, parts, tables, rehearsal, rehearsal_code, rehearsal_step, rehearsal_parts, rehearsal_cursor, pre_migration
FROM app_env_backups_kept;
CREATE INDEX idx_app_env_backups_env ON app_env_backups(app_id, env, id);

CREATE TABLE app_env_backup_parts (
	backup_id TEXT NOT NULL REFERENCES app_env_backups(id) ON DELETE CASCADE,
	part      INTEGER NOT NULL CHECK (part > 0),
	ack       TEXT NOT NULL,
	deferred  INTEGER,
	linked    INTEGER NOT NULL CHECK (linked IN (0, 1)),
	PRIMARY KEY (backup_id, part)
);
INSERT INTO app_env_backup_parts (backup_id, part, ack, deferred, linked)
SELECT backup_id, part, ack, deferred, linked FROM app_env_backup_parts_kept;

CREATE TABLE app_env_restores (
	operation_id     TEXT PRIMARY KEY,
	app_id           TEXT NOT NULL,
	env              TEXT NOT NULL,
	at               TEXT NOT NULL,
	original         TEXT NOT NULL,
	clone            TEXT NOT NULL,
	list_run_id      TEXT,
	point_run_id     TEXT,
	revert_run_id    TEXT,
	current_bookmark TEXT,
	target_bookmark  TEXT,
	undo_bookmark    TEXT,
	arms             INTEGER NOT NULL DEFAULT 0,
	failure          TEXT,
	created_at       INTEGER NOT NULL,
	FOREIGN KEY (operation_id, app_id, env) REFERENCES app_env_data_operations(id, app_id, env) ON DELETE CASCADE
);
INSERT INTO app_env_restores (
	operation_id, app_id, env, at, original, clone, list_run_id, point_run_id, revert_run_id, current_bookmark,
	target_bookmark, undo_bookmark, arms, failure, created_at
)
SELECT
	operation_id, app_id, env, at, original, clone, list_run_id, point_run_id, revert_run_id, current_bookmark,
	target_bookmark, undo_bookmark, arms, failure, created_at
FROM app_env_restores_kept;
DROP TABLE app_env_backup_parts_kept;
DROP TABLE app_env_backups_kept;
DROP TABLE app_env_restores_kept;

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
