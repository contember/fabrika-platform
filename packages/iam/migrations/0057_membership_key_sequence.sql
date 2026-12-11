-- The issuance order of an application environment's membership transport keys (ADR-0022 rule 6). SQLite/D1 dialect;
-- `../migrations-postgres/0057_membership_key_sequence.sql` states the same outcome.
--
-- `membership_transport_key_counters.key_seq` counts an application id's keys, and `seq` is the number a key was issued
-- under. `parent_seq` is the number of the key the issuer had recorded (`keep`), or NULL when it had none.
-- `membershipKeys.issue` deletes only a key numbered below `keep` or issued on top of a key below it: one that no record
-- names now or can name later. A key issued before this file has no number and counts as 0, so no row needs an upgrade
-- step: the issuance that keeps a numbered key deletes it.
CREATE TABLE membership_transport_key_counters (
	app     TEXT PRIMARY KEY,
	key_seq INTEGER NOT NULL
);
ALTER TABLE membership_transport_keys ADD COLUMN seq INTEGER;
ALTER TABLE membership_transport_keys ADD COLUMN parent_seq INTEGER;
CREATE UNIQUE INDEX membership_transport_keys_seq ON membership_transport_keys (app, seq) WHERE seq > 0;
