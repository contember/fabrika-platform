-- A move into the installation's data jurisdiction (ADR-0113 §5): a `relocate` data operation with a restore's record
-- beside its relocation's. The objects the environment listed before it, joined by `,`, are what a deploy back lists again.
-- NULL for a files bucket relocation, which moves no object.
ALTER TABLE app_env_relocations ADD COLUMN source_objects TEXT;
