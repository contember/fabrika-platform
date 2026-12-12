-- An import of a dump the environment did not take (ADR-0098). It runs as a side restore whose clone loads the uploaded
-- dump (`__fabrika/backups/import/<import_dump>/`) instead of the original's backup, and ends once the clone serves:
-- nothing is rewound. `import_digest` is the SHA-256 of the dump's manifest a person approved (`opsImportDigest`).
-- Both are NULL for every other operation; the kind stays `restore`, since SQLite cannot widen its CHECK without
-- rebuilding the table. An existing installation needs no step: no row before this file is an import.
ALTER TABLE app_env_data_operations ADD COLUMN import_dump TEXT;
ALTER TABLE app_env_data_operations ADD COLUMN import_digest TEXT;
