-- A daily backup relies on the last passed rehearsal for at most 30 days (ADR-0070 §7): `rehearsal` stays 'pending',
-- and `rehearsal_basis` and `rehearsal_passed_at` name that rehearsal.
-- No upgrade step: both are null on every earlier backup, which was rehearsed or failed.
ALTER TABLE app_env_backups ADD COLUMN rehearsal_basis TEXT;
ALTER TABLE app_env_backups ADD COLUMN rehearsal_passed_at INTEGER;
