CREATE TABLE iam_data_authority_targets (
 data_registration_id TEXT NOT NULL,
 dataset_id TEXT NOT NULL,
 revision_id TEXT NOT NULL,
 action_id TEXT NOT NULL,
 provisioning_id TEXT NOT NULL,
 policy_digest TEXT NOT NULL,
 target_json TEXT NOT NULL,
 permissions_json TEXT NOT NULL,
 input_digest TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY (data_registration_id, dataset_id, revision_id, action_id)
);
CREATE TABLE iam_data_authority_enrollments (
 provisioning_id TEXT NOT NULL,
 request_id TEXT NOT NULL,
 input_digest TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY (provisioning_id, request_id)
);
CREATE INDEX iam_data_authority_targets_provisioning ON iam_data_authority_targets (provisioning_id);
