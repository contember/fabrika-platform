-- A daily backup of an unchanged schema relies on the last passed rehearsal (ADR-0070 §7): `rehearsal` stays 'pending',
-- `rehearsal_basis` and `rehearsal_passed_at` name that rehearsal, `schema_digest` hashes the dump's DDL and ledger.
-- No upgrade step: a backup without a digest is never a basis, so the first backup after the upgrade rehearses.
ALTER TABLE app_env_backups ADD COLUMN schema_digest TEXT;
ALTER TABLE app_env_backups ADD COLUMN rehearsal_basis TEXT;
ALTER TABLE app_env_backups ADD COLUMN rehearsal_passed_at INTEGER;
