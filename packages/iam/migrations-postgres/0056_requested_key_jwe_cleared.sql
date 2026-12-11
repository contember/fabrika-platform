-- IAM's copy of a requested key ends once the key is delivered or dead (ADR-0083 §8). Postgres dialect;
-- `../migrations/0056_requested_key_jwe_cleared.sql` states the same outcome.
--
-- `jwe` becomes nullable: IAM clears it when Control reports the delivery fetched (`apiKeys.requestedFetched`) and in
-- the daily maintenance once the key has expired or the credential it holds (`credential_id`) is revoked or expired; a
-- rotation revokes that credential, so the copy of a rotated key goes too. The row stays, so the request id keeps
-- refusing a second issuance. An existing row takes the first credential of its principal, the one the issuing
-- transaction wrote, and keeps its JWE until the first maintenance pass clears the dead ones.
ALTER TABLE requested_api_keys ALTER COLUMN jwe DROP NOT NULL;
ALTER TABLE requested_api_keys ADD COLUMN credential_id TEXT;
UPDATE requested_api_keys SET credential_id = (
	SELECT id FROM credentials WHERE credentials.principal_id = requested_api_keys.principal_id ORDER BY created_at, id LIMIT 1
);
