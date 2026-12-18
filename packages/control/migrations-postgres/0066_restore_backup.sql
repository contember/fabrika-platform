-- A side restore whose clone loads one of the environment's recorded backups instead of the freeze backup (ADR-0070 §9):
-- `restore_backup` names that backup (`app_env_backups.id`), and `restore_backup_digest` the digest of its manifest Control
-- verified at the start, which every importer step names. The restore ends once the clone serves: nothing is rewound.
-- NULL for every other operation; the kind stays `restore`. No foreign key: a backup already references its own
-- operation. An existing installation needs no step: no row before this file restores a backup.
ALTER TABLE app_env_data_operations ADD COLUMN restore_backup TEXT;
ALTER TABLE app_env_data_operations ADD COLUMN restore_backup_digest TEXT;
