-- IAM's copy of a requested key ends once the key is delivered or dead (ADR-0083 §8). Postgres dialect;
-- `../migrations/0056_requested_key_jwe_cleared.sql` states the same outcome.
--
-- `jwe` becomes nullable: IAM clears it when Control reports the delivery fetched (`apiKeys.requestedFetched`) and in
-- the daily maintenance once the key has expired or its principal holds no live credential. The row stays, so the
-- request id keeps refusing a second issuance. Existing rows keep their JWE until the first maintenance pass clears the
-- dead ones.
ALTER TABLE requested_api_keys ALTER COLUMN jwe DROP NOT NULL;
