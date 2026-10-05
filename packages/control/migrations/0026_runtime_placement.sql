CREATE TABLE runtime_placement_admissions (
	operation_id TEXT PRIMARY KEY,
	identity_json TEXT NOT NULL,
	identity_sha256 TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('claimed', 'completed')),
	selection_json TEXT
);

CREATE TABLE runtime_placement_exclusions (
	scope_key TEXT PRIMARY KEY,
	operation_id TEXT NOT NULL REFERENCES runtime_placement_admissions(operation_id)
);

CREATE TABLE runtime_placement_effects (
	operation_id TEXT NOT NULL REFERENCES runtime_placement_admissions(operation_id),
	action TEXT NOT NULL,
	PRIMARY KEY (operation_id, action)
);
