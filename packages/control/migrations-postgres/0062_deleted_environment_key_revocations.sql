-- A deleted environment's keys are revoked at IAM: its deletion queues every key its records name, its own workloads'
-- and its connector keys at each owner. A row now names the workload whose keys it revokes: at `<owner>@<env>`, of
-- `kind`, named `name` (a connector key's name is the consuming application).
ALTER TABLE app_env_workload_key_revocations ADD COLUMN kind TEXT NOT NULL DEFAULT 'app';
ALTER TABLE app_env_workload_key_revocations ADD COLUMN name TEXT NOT NULL DEFAULT '';
UPDATE app_env_workload_key_revocations SET name = app_id;
