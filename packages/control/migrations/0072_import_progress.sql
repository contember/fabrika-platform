-- How far a restore's import into its clone has come (ADR-0070 §9), beside the restore's record (0023).
--
-- An import runs over several maintenance passes. Each step the clone answered is recorded here, as a rehearsal's are on
-- its backup (0021), so the next pass goes on from it: `import_step` is the step to send next, `import_parts` how many
-- parts the dump has, `import_part` the last part that step finished, `import_deferred` the parts the link pass takes,
-- joined by commas, and `import_cursor` the last verification answer. NULL: the import has not begun, or an older Control
-- drove it, and it starts from its first step, which the clone answers again.
ALTER TABLE app_env_restores ADD COLUMN import_step TEXT CHECK (import_step IN ('part', 'link', 'verify', 'complete'));
ALTER TABLE app_env_restores ADD COLUMN import_parts INTEGER;
ALTER TABLE app_env_restores ADD COLUMN import_part INTEGER;
ALTER TABLE app_env_restores ADD COLUMN import_deferred TEXT;
ALTER TABLE app_env_restores ADD COLUMN import_cursor TEXT;
