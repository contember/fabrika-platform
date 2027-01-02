-- What the grant a request changes held when the change was asked for. SQLite/D1 dialect;
-- `../migrations-postgres/0069_grant_request_state.sql` states the same outcome.
--
-- A JSON object of the grant's role or actions, its scope values and its end (`grantState`). An `update` or a `revoke`
-- is approved only while the grant still holds exactly that. NULL is a `create`, and a request made before this file,
-- which cannot be approved any more: it is rejected and asked for again, or expires within its seven days.
ALTER TABLE grant_requests ADD COLUMN grant_state TEXT;
