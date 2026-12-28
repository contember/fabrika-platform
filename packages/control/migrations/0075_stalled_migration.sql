-- How many maintenance passes began without progress since the read-only backup before a migration last recorded any
-- (ADR-0069 §3), as `app_env_restores` counts them for a restore (0073). An operation that runs during the upgrade
-- starts at 0.
ALTER TABLE app_env_data_operations ADD COLUMN stalled_passes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE app_env_data_operations ADD COLUMN stalled_at TEXT;
