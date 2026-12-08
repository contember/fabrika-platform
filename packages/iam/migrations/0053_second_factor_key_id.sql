-- The installation key that wraps each sealed TOTP secret. SQLite/D1 dialect;
-- `../migrations-postgres/0053_second_factor_key_id.sql` states the same outcome.
--
-- `FABRIKA_IAM_DATA_KEY` may list several keys during a rotation (`src/data-key.ts`): the first seals, every one opens.
-- `key_id` is the fingerprint of the key that wraps the row's data key. A row sealed before this migration has none and
-- is opened with whichever configured key wraps it; IAM's maintenance pass and the next sign-in write its id.
ALTER TABLE second_factors ADD COLUMN key_id TEXT;
