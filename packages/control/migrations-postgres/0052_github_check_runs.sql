-- What a source connection's GitHub App was verified to hold beyond `push`, and whether Control posts the access check
-- on its pull requests (ADR-0029). Every row from before was verified as subscribed to `push` alone, without Checks.
ALTER TABLE github_source_setup_attempts
	ADD COLUMN app_events_json TEXT NOT NULL DEFAULT '["push"]';
ALTER TABLE github_source_setup_attempts
	ADD COLUMN app_checks INTEGER NOT NULL DEFAULT 0 CHECK (app_checks IN (0,1));
ALTER TABLE github_source_connections_keyed
	ADD COLUMN app_events_json TEXT NOT NULL DEFAULT '["push"]';
ALTER TABLE github_source_connections_keyed
	ADD COLUMN app_checks INTEGER NOT NULL DEFAULT 0 CHECK (app_checks IN (0,1));
ALTER TABLE github_source_connections_keyed
	ADD COLUMN check_runs TEXT NOT NULL DEFAULT 'off' CHECK (check_runs IN ('on','off','awaiting_acceptance'));
