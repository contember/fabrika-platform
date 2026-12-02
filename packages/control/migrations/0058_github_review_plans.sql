-- ADR-0050 §5: an approving GitHub review of a merged pull request, imported as an approved plan when the environment
-- counts GitHub reviews (`planEvidence: console+github`). SQLite cannot change a CHECK, so `approval_plans` is rebuilt
-- for the `github` requester. `approval_plan_entries` references it: its rows are kept aside and restored, so dropping
-- the old table leaves no entry pointing at nothing.
CREATE TABLE approval_plan_entries_kept AS SELECT * FROM approval_plan_entries;
DROP TABLE approval_plan_entries;
CREATE TABLE approval_plans_rebuilt (
	id                            TEXT PRIMARY KEY,
	app_id                        TEXT NOT NULL,
	env                           TEXT NOT NULL,
	commit_sha                    TEXT NOT NULL,
	requester_id                  TEXT NOT NULL,
	requester_type                TEXT NOT NULL,
	requester_label               TEXT NOT NULL,
	requester_credential          TEXT NOT NULL CHECK (requester_credential IN ('oauth', 'key', 'console', 'github')),
	requester_client_id           TEXT,
	requester_grant_id            TEXT,
	outcome                       TEXT NOT NULL CHECK (outcome IN ('none', 'no-widening', 'widening')),
	changes_json                  TEXT NOT NULL,
	candidate_digest              TEXT NOT NULL,
	baseline_digest               TEXT NOT NULL,
	baseline_run_id               TEXT,
	state                         TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'revoked')),
	partial_approver_id           TEXT,
	partial_approver_label        TEXT,
	partial_approved_at           INTEGER,
	partial_step_up_credential_id TEXT,
	partial_step_up_at            INTEGER,
	decided_by_id                 TEXT,
	decided_by_label              TEXT,
	decided_at                    INTEGER,
	decided_step_up_credential_id TEXT,
	decided_step_up_at            INTEGER,
	revoked_by_id                 TEXT,
	revoked_by_label              TEXT,
	revoked_at                    INTEGER,
	deadline                      INTEGER NOT NULL,
	expires_at                    INTEGER,
	created_at                    INTEGER NOT NULL,
	updated_at                    INTEGER NOT NULL
);
INSERT INTO approval_plans_rebuilt (id, app_id, env, commit_sha, requester_id, requester_type, requester_label, requester_credential, requester_client_id, requester_grant_id, outcome, changes_json, candidate_digest, baseline_digest, baseline_run_id, state, partial_approver_id, partial_approver_label, partial_approved_at, partial_step_up_credential_id, partial_step_up_at, decided_by_id, decided_by_label, decided_at, decided_step_up_credential_id, decided_step_up_at, revoked_by_id, revoked_by_label, revoked_at, deadline, expires_at, created_at, updated_at)
	SELECT id, app_id, env, commit_sha, requester_id, requester_type, requester_label, requester_credential, requester_client_id, requester_grant_id, outcome, changes_json, candidate_digest, baseline_digest, baseline_run_id, state, partial_approver_id, partial_approver_label, partial_approved_at, partial_step_up_credential_id, partial_step_up_at, decided_by_id, decided_by_label, decided_at, decided_step_up_credential_id, decided_step_up_at, revoked_by_id, revoked_by_label, revoked_at, deadline, expires_at, created_at, updated_at FROM approval_plans;
DROP TABLE approval_plans;
ALTER TABLE approval_plans_rebuilt RENAME TO approval_plans;
CREATE INDEX idx_approval_plans_state ON approval_plans(state, deadline);
CREATE INDEX idx_approval_plans_env ON approval_plans(app_id, env, id);
CREATE TABLE approval_plan_entries (
	id              TEXT PRIMARY KEY,
	plan_id         TEXT NOT NULL REFERENCES approval_plans(id),
	app_id          TEXT NOT NULL,
	env             TEXT NOT NULL,
	subject         TEXT NOT NULL,
	before_hash     TEXT NOT NULL,
	after_hash      TEXT NOT NULL,
	lines_json      TEXT NOT NULL,
	state           TEXT NOT NULL CHECK (state IN ('pending', 'active', 'consumed', 'revoked')),
	expires_at      INTEGER,
	consumed_by_run TEXT,
	consumed_at     INTEGER
);
INSERT INTO approval_plan_entries (id, plan_id, app_id, env, subject, before_hash, after_hash, lines_json, state, expires_at, consumed_by_run, consumed_at)
	SELECT id, plan_id, app_id, env, subject, before_hash, after_hash, lines_json, state, expires_at, consumed_by_run, consumed_at FROM approval_plan_entries_kept;
DROP TABLE approval_plan_entries_kept;
CREATE INDEX idx_approval_plan_entries_cover ON approval_plan_entries(app_id, env, state, subject);
CREATE INDEX idx_approval_plan_entries_plan ON approval_plan_entries(plan_id);

-- The evidence of an imported plan, stored rather than read again. A review id is unique per environment and the row is
-- never deleted, so an environment imports the same review once, whatever later becomes of its entries. GitHub's ids
-- are kept as decimal text: they outgrow an int4, and Control reads no BIGINT into JS.
CREATE TABLE approval_plan_github_reviews (
	plan_id                 TEXT PRIMARY KEY REFERENCES approval_plans(id),
	app_id                  TEXT NOT NULL,
	env                     TEXT NOT NULL,
	review_id               TEXT NOT NULL,
	repository_id           TEXT NOT NULL,
	pull_number             INTEGER NOT NULL,
	check_id                TEXT NOT NULL,
	reviewed_sha            TEXT NOT NULL,
	reviewer_principal_id   TEXT NOT NULL,
	reviewer_github_user_id TEXT NOT NULL,
	reviewer_login          TEXT NOT NULL,
	reviewed_at             INTEGER NOT NULL
);

-- A review is imported once per environment: one that approved a change for `stage` counts again for `prod`.
CREATE UNIQUE INDEX idx_approval_plan_github_reviews_review ON approval_plan_github_reviews(app_id, env, review_id);

-- What a pull request head's check run showed, and when: from when GitHub accepted a row's post until Control replaced
-- it with another post on the head (marked before that post goes out). A review counts only for the row its check run
-- showed when the review was submitted; a row posted before 0057 has neither and counts for no review.
ALTER TABLE pull_request_access_checks ADD COLUMN shown_from INTEGER;
ALTER TABLE pull_request_access_checks ADD COLUMN shown_until INTEGER;
