-- The access check Control posted on a pull request head, one row per compared environment and baseline (the spec
-- `docs/specs/access-diff-as-a-github-check.md`). A redelivered webhook, a reopened pull request or a second
-- `synchronize` to the same head finds the row and posts nothing; a new baseline of the environment computes again and
-- replaces the check run the head already has. `check_run_id` is GitHub's id as text (it exceeds a 32-bit integer), NULL
-- while the job that claimed the row has not posted yet.
CREATE TABLE pull_request_access_checks (
	id               TEXT PRIMARY KEY,
	app_id           TEXT NOT NULL,
	env              TEXT NOT NULL,
	head_sha         TEXT NOT NULL,
	baseline_digest  TEXT NOT NULL,
	candidate_digest TEXT,
	outcome          TEXT NOT NULL CHECK (outcome IN ('none','no-widening','widening','refused')),
	pull_number      INTEGER NOT NULL CHECK (pull_number > 0),
	check_run_id     TEXT,
	created_at       INTEGER NOT NULL,
	FOREIGN KEY (app_id, env) REFERENCES app_envs(app_id, env) ON DELETE CASCADE
);

CREATE UNIQUE INDEX idx_pull_request_access_checks_key
	ON pull_request_access_checks(app_id, env, head_sha, baseline_digest);
