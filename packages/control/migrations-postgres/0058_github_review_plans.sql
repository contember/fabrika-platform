-- ADR-0050 §5: an approving GitHub review of a merged pull request, imported as an approved plan when the environment
-- counts GitHub reviews (`planEvidence: console+github`). Postgres dialect; `../migrations/0058_github_review_plans.sql`
-- states the same outcome.
ALTER TABLE approval_plans DROP CONSTRAINT approval_plans_requester_credential_check;
ALTER TABLE approval_plans ADD CONSTRAINT approval_plans_requester_credential_check
	CHECK (requester_credential IN ('oauth', 'key', 'console', 'github'));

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
