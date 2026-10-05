CREATE TABLE delivery_native_published_runs (
	run_id TEXT PRIMARY KEY REFERENCES runs(id),
	identity_json TEXT NOT NULL,
	identity_sha256 TEXT NOT NULL,
	artifact_json TEXT,
	artifact_sha256 TEXT,
	approval_reference TEXT UNIQUE,
	handle_json TEXT,
	CHECK ((artifact_json IS NULL AND artifact_sha256 IS NULL AND approval_reference IS NULL)
		OR (artifact_json IS NOT NULL AND artifact_sha256 IS NOT NULL AND approval_reference IS NOT NULL))
);
