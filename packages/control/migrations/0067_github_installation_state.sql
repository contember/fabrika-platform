-- What GitHub last told Control of a source connection's installation: an `installation` delivery records `suspended`
-- or `deleted`, an `unsuspend` delivery or a reconcile that reads it installed again `active` (ADR-0029). Every row from
-- before was connected to an installation Control last saw active.
ALTER TABLE github_source_connections_keyed
	ADD COLUMN installation_state TEXT NOT NULL DEFAULT 'active' CHECK (installation_state IN ('active','suspended','deleted'));
