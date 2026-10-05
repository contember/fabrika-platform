CREATE TABLE execution_cloudflare_check_inputs (
	reference TEXT PRIMARY KEY,
	input_json TEXT NOT NULL
);
CREATE TABLE execution_cloudflare_worker_builds (
	reference TEXT PRIMARY KEY,
	installation_id TEXT NOT NULL,
	project_id TEXT NOT NULL,
	request_digest TEXT NOT NULL,
	request_json TEXT NOT NULL,
	output_refs_json TEXT NOT NULL,
	owner_token TEXT,
	result_json TEXT,
	withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1))
);
CREATE UNIQUE INDEX execution_cloudflare_worker_build_lane
	ON execution_cloudflare_worker_builds (installation_id, project_id)
	WHERE owner_token IS NOT NULL AND result_json IS NULL;
CREATE TABLE execution_cloudflare_worker_approvals (
	reference TEXT PRIMARY KEY,
	request_digest TEXT NOT NULL,
	request_json TEXT NOT NULL,
	approval_json TEXT,
	withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1))
);
