CREATE TABLE delivery_platform_policy (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	revision INTEGER NOT NULL CHECK (revision > 0),
	organization TEXT NOT NULL,
	policy_json TEXT NOT NULL
);

CREATE TABLE delivery_project_owners (
	app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
	principal_id TEXT NOT NULL
);

CREATE TABLE delivery_project_policy (
	app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
	revision INTEGER NOT NULL CHECK (revision > 0),
	policy_json TEXT NOT NULL
);

CREATE TABLE delivery_decisions (
	decision_id TEXT PRIMARY KEY,
	app_id TEXT NOT NULL,
	env TEXT NOT NULL,
	decision_json TEXT NOT NULL,
	revoked_at INTEGER
);

CREATE TABLE delivery_approvals (
	approval_id TEXT PRIMARY KEY,
	decision_id TEXT NOT NULL UNIQUE REFERENCES delivery_decisions(decision_id) ON DELETE CASCADE,
	approval_json TEXT NOT NULL,
	revoked_at INTEGER
);

CREATE TABLE delivery_source_operations (
	operation_id TEXT PRIMARY KEY,
	decision_id TEXT NOT NULL REFERENCES delivery_decisions(decision_id) ON DELETE RESTRICT,
	request_json TEXT NOT NULL,
	actor_json TEXT NOT NULL,
	result_json TEXT
);

ALTER TABLE runs ADD COLUMN delivery_decision_id TEXT REFERENCES delivery_decisions(decision_id) ON DELETE RESTRICT;
ALTER TABLE runs ADD COLUMN registration_sha256 TEXT;

CREATE TABLE delivery_publications (
	operation_id TEXT PRIMARY KEY,
	publication_id TEXT NOT NULL UNIQUE,
	revision_id TEXT NOT NULL,
	app_id TEXT NOT NULL,
	env TEXT NOT NULL,
	input_json TEXT NOT NULL,
	actor_json TEXT NOT NULL,
	reservation_json TEXT NOT NULL,
	intent_json TEXT,
	bundle_json TEXT,
	CHECK ((intent_json IS NULL) = (bundle_json IS NULL))
);

CREATE TABLE delivery_operation_outbox (
	operation_id TEXT PRIMARY KEY,
	identity_json TEXT NOT NULL,
	request_json TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('ready', 'dispatched')),
	status_json TEXT,
	publication_id TEXT
);

CREATE INDEX delivery_publications_revision ON delivery_publications(revision_id, app_id, env);
CREATE INDEX delivery_outbox_publication ON delivery_operation_outbox(publication_id);

ALTER TABLE github_source_setup_attempts ADD COLUMN capability TEXT NOT NULL DEFAULT 'source-read' CHECK (capability IN ('source-read', 'builder-write'));
ALTER TABLE github_source_connections_keyed ADD COLUMN capability TEXT NOT NULL DEFAULT 'source-read' CHECK (capability IN ('source-read', 'builder-write'));

CREATE TABLE delivery_transaction_assertions (assertion_id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK (valid = 1));

CREATE TABLE delivery_compilation_claims (
	operation_id TEXT PRIMARY KEY REFERENCES delivery_publications(operation_id) ON DELETE RESTRICT,
	owner_id TEXT NOT NULL,
	read_only INTEGER NOT NULL CHECK (read_only IN (0, 1)),
	output_sha256 TEXT,
	conflicted INTEGER NOT NULL DEFAULT 0 CHECK (conflicted IN (0, 1))
);

CREATE TABLE delivery_hosted_bindings (
	binding_id TEXT PRIMARY KEY,
	app_id TEXT NOT NULL,
	env TEXT NOT NULL,
	binding_json TEXT NOT NULL,
	UNIQUE (app_id, env)
);

CREATE TABLE delivery_revision_enrollments (
	receipt_id TEXT PRIMARY KEY,
	binding_id TEXT NOT NULL REFERENCES delivery_hosted_bindings(binding_id) ON DELETE RESTRICT,
	revision_id TEXT NOT NULL,
	dataset_id TEXT NOT NULL UNIQUE,
	identity_json TEXT NOT NULL,
	receipt_json TEXT NOT NULL,
	accepted INTEGER NOT NULL CHECK (accepted IN (0, 1)),
	UNIQUE (binding_id, revision_id)
);

CREATE TABLE delivery_revision_source_enrollments (
	binding_id TEXT NOT NULL REFERENCES delivery_hosted_bindings(binding_id) ON DELETE RESTRICT,
	revision_id TEXT NOT NULL,
	identity_json TEXT NOT NULL,
	compilation_json TEXT NOT NULL,
	receipt_json TEXT,
	conflicted INTEGER NOT NULL CHECK (conflicted IN (0, 1)),
	PRIMARY KEY (binding_id, revision_id)
);
