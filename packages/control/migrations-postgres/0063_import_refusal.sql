-- Why the object refused a step of a restore's or an upload's import (ADR-0070 §9, ADR-0099): its refusal code
-- (`schema_mismatch`, say) and the table it named, if any. Both are NULL for every other operation and while no step
-- was refused. An existing installation needs no step: an operation that failed before this file keeps NULL.
ALTER TABLE app_env_data_operations ADD COLUMN import_refusal TEXT;
ALTER TABLE app_env_data_operations ADD COLUMN import_refusal_table TEXT;
