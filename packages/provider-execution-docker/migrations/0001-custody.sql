CREATE TABLE execution_docker_lanes (
    installation_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    lock_token TEXT NOT NULL,
    PRIMARY KEY (installation_id, project_id)
);
CREATE TABLE execution_docker_records (
    reference TEXT PRIMARY KEY,
    installation_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    attempt_json TEXT NOT NULL,
    target_json TEXT NOT NULL,
    prepare_digest TEXT NOT NULL,
    input_digest TEXT,
    result_json TEXT,
    tombstone INTEGER NOT NULL DEFAULT 0 CHECK (tombstone IN (0, 1)),
    terminated INTEGER NOT NULL DEFAULT 0 CHECK (terminated IN (0, 1)),
    lock_token TEXT NOT NULL,
    UNIQUE (installation_id, attempt_id),
    UNIQUE (reference, installation_id, project_id),
    FOREIGN KEY (installation_id, project_id) REFERENCES execution_docker_lanes(installation_id, project_id)
);
CREATE TABLE execution_docker_admissions (
    owner_token TEXT PRIMARY KEY,
    reference TEXT NOT NULL REFERENCES execution_docker_records(reference),
    installation_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('execute', 'cleanup')),
    input_digest TEXT NOT NULL,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    closure TEXT CHECK (closure IN ('completed', 'not-sent', 'terminated')),
    FOREIGN KEY (reference, installation_id, project_id) REFERENCES execution_docker_records(reference, installation_id, project_id)
);
CREATE UNIQUE INDEX execution_docker_one_active ON execution_docker_admissions(reference) WHERE active = 1;
CREATE UNIQUE INDEX execution_docker_one_active_lane ON execution_docker_admissions(installation_id, project_id) WHERE active = 1;
CREATE INDEX execution_docker_inventory ON execution_docker_records(installation_id, reference);
