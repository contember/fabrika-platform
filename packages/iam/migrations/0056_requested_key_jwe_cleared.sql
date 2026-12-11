-- IAM's copy of a requested key ends once the key is delivered or dead (ADR-0083 §8). SQLite/D1 dialect;
-- `../migrations-postgres/0056_requested_key_jwe_cleared.sql` states the same outcome.
--
-- `jwe` becomes nullable: IAM clears it when Control reports the delivery fetched (`apiKeys.requestedFetched`) and in
-- the daily maintenance once the key has expired or its principal holds no live credential. The row stays, so the
-- request id keeps refusing a second issuance. SQLite cannot drop NOT NULL, so the table is rebuilt; nothing references
-- it. Existing rows keep their JWE until the first maintenance pass clears the dead ones.
CREATE TABLE requested_api_keys_rebuilt (
	approval_request_id TEXT PRIMARY KEY,
	principal_id        TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
	input_digest        TEXT NOT NULL,
	jwe                 TEXT,
	expires_at          INTEGER NOT NULL,
	created_at          INTEGER NOT NULL
);
INSERT INTO requested_api_keys_rebuilt (approval_request_id, principal_id, input_digest, jwe, expires_at, created_at)
	SELECT approval_request_id, principal_id, input_digest, jwe, expires_at, created_at FROM requested_api_keys;
DROP TABLE requested_api_keys;
ALTER TABLE requested_api_keys_rebuilt RENAME TO requested_api_keys;
