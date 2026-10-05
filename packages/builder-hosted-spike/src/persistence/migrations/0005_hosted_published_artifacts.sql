CREATE TABLE builder_hosted_published_artifacts (
	commit_sha TEXT NOT NULL, allocation_sha256 TEXT NOT NULL,
	revision_id TEXT NOT NULL REFERENCES builder_revisions(id), preview_operation_id TEXT NOT NULL REFERENCES builder_hosted_operations(id),
	source_operation_id TEXT NOT NULL REFERENCES builder_hosted_operations(id), run_id TEXT NOT NULL,
	document TEXT NOT NULL, document_sha256 TEXT NOT NULL,
	PRIMARY KEY (commit_sha, allocation_sha256)
);
