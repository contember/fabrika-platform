-- A deleted environment's own workload keys (job, webhook, public procedure) are revoked at IAM: its deletion queues
-- one row per recorded key here, revoked up to that credential (`through`), and the maintenance pass sends them. Its
-- connector keys go to `app_env_workload_key_revocations` as a dropped import's do. A table of its own, because a
-- Control of an earlier release, still running during a rolling upgrade, reads every row of that one as a connector's.
-- No foreign key: the environment is gone, and a revocation IAM has not confirmed must stay.
CREATE TABLE app_env_deleted_workload_key_revocations (
	app_id     TEXT NOT NULL,
	env        TEXT NOT NULL,
	kind       TEXT NOT NULL,
	name       TEXT NOT NULL,
	through    TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (app_id, env, kind, name, through)
);
