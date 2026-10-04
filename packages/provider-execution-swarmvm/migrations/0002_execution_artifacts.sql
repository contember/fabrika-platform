CREATE TABLE execution_swarmvm_artifacts (
    reference TEXT PRIMARY KEY REFERENCES execution_swarmvm_custody(reference),
    installation_id TEXT NOT NULL,
    revision_digest TEXT NOT NULL,
    recipe_digest TEXT NOT NULL,
    execution_provider TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    digest TEXT,
    bytes INTEGER,
    content_base64 TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
    CHECK ((outcome = 'succeeded' AND digest IS NOT NULL AND bytes IS NOT NULL AND content_base64 IS NOT NULL)
        OR (outcome = 'failed' AND digest IS NULL AND bytes IS NULL AND content_base64 IS NULL))
);
