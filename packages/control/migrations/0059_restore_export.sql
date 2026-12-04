-- The export of a side restore's rewound original (ADR-0070 §9 step 7). Once the rewind is checked, the restore takes a
-- consistent backup of the original, which then holds the rows as they were at the target time, so a restore operation
-- has two backups: the one of the serving object before the freeze (`rewound` 0) and that one (`rewound` 1). Every
-- other operation keeps one. `table_rows` is the JSON array of `{ name, rows }` the dump's tables finished with, in load
-- order, set once the upload completed; NULL before that and for every backup before this migration. SQLite cannot drop
-- a UNIQUE, so `app_env_backups` is rebuilt; `app_env_backup_parts` references it, so its rows are kept aside and
-- restored, and dropping the old table cascades into nothing.
CREATE TABLE app_env_backup_parts_kept AS SELECT * FROM app_env_backup_parts;
CREATE TABLE app_env_backups_kept AS SELECT * FROM app_env_backups;
DROP TABLE app_env_backup_parts;
DROP TABLE app_env_backups;

CREATE TABLE app_env_backups (
	id               TEXT PRIMARY KEY,
	app_id           TEXT NOT NULL,
	env              TEXT NOT NULL,
	operation_id     TEXT NOT NULL,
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
	rewound          INTEGER NOT NULL DEFAULT 0 CHECK (rewound IN (0, 1)),
	table_rows       TEXT,
	UNIQUE (operation_id, rewound),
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
DROP TABLE app_env_backup_parts_kept;
DROP TABLE app_env_backups_kept;
