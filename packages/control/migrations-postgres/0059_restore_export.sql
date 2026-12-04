-- The export of a side restore's rewound original (ADR-0070 §9 step 7). Once the rewind is checked, the restore takes a
-- consistent backup of the original, which then holds the rows as they were at the target time, so a restore operation
-- has two backups: the one of the serving object before the freeze (`rewound` 0) and that one (`rewound` 1). Every
-- other operation keeps one. `table_rows` is the JSON array of `{ name, rows }` the dump's tables finished with, in load
-- order, set once the upload completed; NULL before that and for every backup before this migration.
ALTER TABLE app_env_backups ADD COLUMN rewound INTEGER NOT NULL DEFAULT 0 CHECK (rewound IN (0, 1));
ALTER TABLE app_env_backups ADD COLUMN table_rows TEXT;
ALTER TABLE app_env_backups DROP CONSTRAINT app_env_backups_operation_id_key;
ALTER TABLE app_env_backups ADD CONSTRAINT app_env_backups_operation_id_rewound_key UNIQUE (operation_id, rewound);
