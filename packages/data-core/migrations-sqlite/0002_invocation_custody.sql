CREATE TABLE IF NOT EXISTS data_invocation_custody (
	id TEXT PRIMARY KEY REFERENCES data_invocations(id),
	token_hash TEXT NOT NULL UNIQUE,
	authority_ref TEXT NOT NULL,
	snapshot_json TEXT NOT NULL,
	initial_permission_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS data_outbox_events (
	id TEXT PRIMARY KEY,
	dataset_id TEXT NOT NULL REFERENCES data_dataset_state(dataset_id),
	revision_id TEXT NOT NULL,
	action_id TEXT NOT NULL,
	actor_id TEXT NOT NULL,
	invocation_id TEXT NOT NULL REFERENCES data_invocations(id),
	operation_id TEXT NOT NULL REFERENCES data_receipts(operation_id),
	integration_id TEXT NOT NULL,
	target_id TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	payload_digest TEXT NOT NULL,
	authority_ref TEXT NOT NULL,
	authority_generation TEXT NOT NULL,
	policy_generation TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 3),
	status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'cancelled', 'unknown', 'failed')),
	attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
	fence INTEGER NOT NULL DEFAULT 0 CHECK (fence >= 0),
	owner_token TEXT,
	cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1))
);

CREATE INDEX IF NOT EXISTS data_outbox_invocation ON data_outbox_events (invocation_id, status);
