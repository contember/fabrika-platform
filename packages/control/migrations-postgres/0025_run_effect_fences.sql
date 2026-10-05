CREATE TABLE run_effect_fences (
	app_id TEXT NOT NULL,
	env TEXT NOT NULL,
	run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE RESTRICT,
	PRIMARY KEY (app_id, env)
);

INSERT INTO run_effect_fences (app_id, env, run_id)
SELECT app_id, env, MIN(id) FROM runs
WHERE status = 'running' OR (status = 'pending' AND external_run_id IS NOT NULL)
GROUP BY app_id, env;
