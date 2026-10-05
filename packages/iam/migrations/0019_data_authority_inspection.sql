CREATE TABLE iam_data_authority_inspection_targets (
 inspection_registration_id TEXT NOT NULL,
 data_registration_id TEXT NOT NULL,
 dataset_id TEXT NOT NULL,
 revision_id TEXT NOT NULL,
 action_id TEXT NOT NULL,
 source_app TEXT NOT NULL,
 source_audience TEXT NOT NULL,
 provisioning_id TEXT NOT NULL,
 policy_digest TEXT NOT NULL,
 reader_digest TEXT NOT NULL,
 exact_input_json TEXT NOT NULL,
 enrollment_input_digest TEXT NOT NULL,
 input_digest TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY (inspection_registration_id, data_registration_id, dataset_id, revision_id, action_id, source_app, source_audience)
);
CREATE TABLE iam_data_authority_inspection_enrollments (
 provisioning_id TEXT NOT NULL,
 request_id TEXT NOT NULL,
 input_digest TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY (provisioning_id, request_id)
);
CREATE INDEX iam_data_authority_inspection_provisioning ON iam_data_authority_inspection_targets (provisioning_id);
