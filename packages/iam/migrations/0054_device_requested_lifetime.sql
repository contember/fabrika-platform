-- The grant lifetime a device client asks for at its start (`lifetime`, in seconds). SQLite/D1 dialect;
-- `../migrations-postgres/0054_device_requested_lifetime.sql` states the same outcome.
--
-- The device page offers it and every shorter lifetime, never a longer one, and the approval refuses a longer one. NULL is
-- a request that named none: the page offers every lifetime the request may have, as before this file. An attempt lives
-- thirty minutes at most, so no row needs an upgrade step.
ALTER TABLE oauth_device_authorizations ADD COLUMN requested_lifetime_seconds INTEGER;
