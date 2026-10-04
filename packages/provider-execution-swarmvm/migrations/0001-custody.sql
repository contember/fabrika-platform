CREATE TABLE execution_swarmvm_lanes (
    installation_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    active_admission_id TEXT,
    closed_admission_id TEXT,
    PRIMARY KEY (installation_id, project_id)
);

CREATE TABLE execution_swarmvm_custody (
    reference TEXT PRIMARY KEY,
    installation_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    pool_binding_id TEXT NOT NULL,
    attempt_json TEXT NOT NULL,
    target_json TEXT NOT NULL,
    input_json TEXT,
    input_hash TEXT,
    preparation_hash TEXT NOT NULL,
    tombstoned INTEGER NOT NULL DEFAULT 0 CHECK (tombstoned IN (0, 1)),
    active_admission_id TEXT,
    closed_admission_id TEXT,
    container_id TEXT,
    encrypted_lease TEXT,
    owned INTEGER NOT NULL DEFAULT 0 CHECK (owned IN (0, 1)),
    termination_record TEXT CHECK (termination_record IN ('never-allocated', 'deleted', 'released-reset', 'stopped')),
    created_at INTEGER NOT NULL,
    UNIQUE (installation_id, attempt_id),
    FOREIGN KEY (installation_id, project_id) REFERENCES execution_swarmvm_lanes(installation_id, project_id),
    CHECK ((input_json IS NULL AND input_hash IS NULL) OR (input_json IS NOT NULL AND input_hash IS NOT NULL))
);

CREATE TABLE execution_swarmvm_admissions (
    id TEXT PRIMARY KEY,
    custody_reference TEXT NOT NULL REFERENCES execution_swarmvm_custody(reference),
    installation_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    owner_token TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('allocate', 'execute', 'renew', 'cleanup')),
    request_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'closed')),
    outcome TEXT CHECK (outcome IN ('completed', 'not-sent')),
    created_at INTEGER NOT NULL,
    closed_at INTEGER,
    FOREIGN KEY (installation_id, project_id) REFERENCES execution_swarmvm_lanes(installation_id, project_id),
    CHECK ((state = 'active' AND outcome IS NULL AND closed_at IS NULL)
        OR (state = 'closed' AND outcome IS NOT NULL AND closed_at IS NOT NULL))
);

CREATE UNIQUE INDEX execution_swarmvm_one_active
    ON execution_swarmvm_admissions (custody_reference) WHERE state = 'active';
CREATE UNIQUE INDEX execution_swarmvm_one_active_lane
    ON execution_swarmvm_admissions (installation_id, project_id) WHERE state = 'active';
CREATE INDEX execution_swarmvm_inventory
    ON execution_swarmvm_custody (installation_id, reference);
