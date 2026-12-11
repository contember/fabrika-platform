-- The version an environment runs, for the workload keys Control renews without a deploy (ADR-0022 "Principal kinds").
--
-- `runs.handed_workload_variables` is the JSON list of the key slots a run handed (`[{ kind, name, variables }]`, names
-- only, never a key), written before the provider call. `runs.deployed_at` (unix seconds) is when Control saw the run's
-- provider deploy succeed, even when a later step (the IAM schema) failed the run, and never for a dry run; a run that
-- succeeded with a snapshot before this file deployed too, and gets 0 (a dry run stores none). `app_env_running_versions` names the run whose provider deploy last succeeded, and
-- `app_env_running_candidates` each later run that reached the provider and failed without the provider saying it
-- changed nothing: any of them may be the version that runs. An environment without a row has its record rebuilt from
-- its runs by the first renewal, so no row needs an upgrade step here.
--
-- `app_env_workload_key_revocations` holds the connector keys a dropped import still has at its owner: the record is
-- deleted and the revocation queued in one batch, so a revoked key is never handed again, and the queue is retried
-- until IAM confirms (`through`: revoke the pair's keys up to this credential). No foreign key: deleting the consuming
-- environment must not drop a revocation IAM has not confirmed.
ALTER TABLE runs ADD COLUMN handed_workload_variables TEXT;
ALTER TABLE runs ADD COLUMN deployed_at INTEGER;
UPDATE runs SET deployed_at = 0 WHERE status = 'succeeded' AND snapshot_json IS NOT NULL;
CREATE TABLE app_env_running_versions (
	app_id      TEXT NOT NULL,
	env         TEXT NOT NULL,
	run_id      TEXT NOT NULL,
	recorded_at INTEGER NOT NULL,
	PRIMARY KEY (app_id, env),
	FOREIGN KEY (app_id, env) REFERENCES app_envs(app_id, env) ON DELETE CASCADE
);
CREATE TABLE app_env_running_candidates (
	app_id TEXT NOT NULL,
	env    TEXT NOT NULL,
	run_id TEXT NOT NULL,
	PRIMARY KEY (app_id, env, run_id),
	FOREIGN KEY (app_id, env) REFERENCES app_envs(app_id, env) ON DELETE CASCADE
);
CREATE TABLE app_env_workload_key_revocations (
	app_id     TEXT NOT NULL,
	env        TEXT NOT NULL,
	owner      TEXT NOT NULL,
	through    TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (app_id, env, owner, through)
);
