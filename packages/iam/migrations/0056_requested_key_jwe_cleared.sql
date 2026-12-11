-- IAM's copy of a requested key ends once the key is delivered or dead (ADR-0083 §8). SQLite/D1 dialect;
-- `../migrations-postgres/0056_requested_key_jwe_cleared.sql` states the same outcome.
--
-- `jwe` becomes nullable: IAM clears it when Control reports the delivery fetched (`apiKeys.requestedFetched`) and in
-- the daily maintenance once the key has expired or the credential it holds (`credential_id`) is revoked or expired; a
-- rotation revokes that credential, so the copy of a rotated key goes too. The row stays, so the request id keeps
-- refusing a second issuance. SQLite cannot drop NOT NULL, so the table is rebuilt; nothing references it. An existing
-- row takes the first credential of its principal, the one the issuing transaction wrote, and keeps its JWE until the
-- first maintenance pass clears the dead ones.
CREATE TABLE requested_api_keys_rebuilt (
	approval_request_id TEXT PRIMARY KEY,
	principal_id        TEXT NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
	credential_id       TEXT,
	input_digest        TEXT NOT NULL,
	jwe                 TEXT,
	expires_at          INTEGER NOT NULL,
	created_at          INTEGER NOT NULL
);
INSERT INTO requested_api_keys_rebuilt (approval_request_id, principal_id, credential_id, input_digest, jwe, expires_at, created_at)
	SELECT approval_request_id, principal_id,
		(SELECT id FROM credentials WHERE credentials.principal_id = requested_api_keys.principal_id ORDER BY created_at, id LIMIT 1),
		input_digest, jwe, expires_at, created_at
	FROM requested_api_keys;
DROP TABLE requested_api_keys;
ALTER TABLE requested_api_keys_rebuilt RENAME TO requested_api_keys;
