-- The revision of a principal's sign-ins. SQLite/D1 dialect; `../migrations-postgres/0068_principal_sign_in_revision.sql` states
-- the same outcome.
--
-- Whatever ends all of an account's sign-ins, changes its password, removes its second factor or disables it moves the
-- revision on. A sign-in that waits for its second factor holds the revision its first factor saw and opens only under
-- the same one. Ending the sign-ins of an account that has none open writes nothing else to compare.
ALTER TABLE principals ADD COLUMN sign_in_revision INTEGER NOT NULL DEFAULT 0;
