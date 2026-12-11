-- The issuance order of a workload's keys (ADR-0022 "Principal kinds"). SQLite/D1 dialect;
-- `../migrations-postgres/0055_workload_key_sequence.sql` states the same outcome.
--
-- Each workload numbers its keys: `workload_principals.key_seq` counts them, and `workload_seq` is the number a key was
-- issued under. `workload_parent_seq` is the number of the key the issuer had recorded (`keep`), or NULL when it had
-- none. `workloads.issueKey` revokes only a key numbered below `keep` or issued on top of a key below it: one that no
-- record names now or can name later, whatever clock or second it was issued in. A key issued before this file has no
-- number and counts as 0, so no row needs an upgrade step: the issuance that keeps a numbered key revokes it.
ALTER TABLE workload_principals ADD COLUMN key_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE credentials ADD COLUMN workload_seq INTEGER;
ALTER TABLE credentials ADD COLUMN workload_parent_seq INTEGER;
CREATE UNIQUE INDEX idx_credentials_workload_seq ON credentials(principal_id, workload_seq) WHERE workload_seq > 0;
