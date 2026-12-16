-- A daily backup whose dump has the DDL and migration ledger of the last passed rehearsal, within 30 days of it, is not
-- rehearsed again (ADR-0070 §8): `rehearsal` stays 'pending' (the CHECK cannot widen on SQLite), `rehearsal_basis` names
-- the backup whose rehearsal passed and `rehearsal_passed_at` when. `schema_digest` is the SHA-256 of the dump's DDL and
-- ledger. An existing installation needs no step: a backup without a digest is never a basis, so the first backup after
-- the upgrade rehearses.
ALTER TABLE app_env_backups ADD COLUMN schema_digest TEXT;
ALTER TABLE app_env_backups ADD COLUMN rehearsal_basis TEXT;
ALTER TABLE app_env_backups ADD COLUMN rehearsal_passed_at INTEGER;
