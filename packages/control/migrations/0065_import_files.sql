-- The stored files an import copies from another environment of the same application (ADR-0099): that environment, the
-- SHA-256 and the number of the object keys a person approved (`files_from_*`), and the copy's progress: the last key
-- it handled (`files_after`), and how many keys it copied and found missing in the source bucket. The copy runs at the
-- step `copy`, which the CHECK already admits, so the table is not rebuilt. All are NULL or 0 for every other operation.
-- An existing installation needs no step: no row before this file copies files.
ALTER TABLE app_env_data_operations ADD COLUMN files_from_env TEXT;
ALTER TABLE app_env_data_operations ADD COLUMN files_from_digest TEXT;
ALTER TABLE app_env_data_operations ADD COLUMN files_from_count INTEGER;
ALTER TABLE app_env_data_operations ADD COLUMN files_after TEXT;
ALTER TABLE app_env_data_operations ADD COLUMN files_copied INTEGER NOT NULL DEFAULT 0;
ALTER TABLE app_env_data_operations ADD COLUMN files_missing INTEGER NOT NULL DEFAULT 0;
