-- What a session records about its sign-in: any method, when it was last used, and which browser holds it (ADR-0102).
-- Postgres dialect; `../migrations/0059_sessions_method.sql` states the same outcome. Every session keeps its method.
--
-- The CHECK no longer lists the methods. The type `AuthenticationMethod` and `sessionUsable` decide them, and
-- `sessionUsable` refuses a method it does not know, so an older release refuses a newer release's session. What stays
-- checked is the shape: only a sign-in through an identity provider and the local development login carry a subject, and
-- only a terminal's carries a terminal.
--
-- `last_used_at` is when an application last asked for a token of the session, at most once a day, `client_label` the
-- browser's family and system, `client_country` the country its request came from where the platform knows it, and
-- `ephemeral` a sign-in on somebody else's computer. All are empty on every session from before this file.
ALTER TABLE sessions DROP CONSTRAINT sessions_authentication_method_check;

ALTER TABLE sessions DROP CONSTRAINT sessions_method_subject_check;

ALTER TABLE sessions ADD CONSTRAINT sessions_method_subject_check
	CHECK ((authentication_method IN ('oidc', 'local_dev')) = (idp_sub IS NOT NULL));

ALTER TABLE sessions ADD COLUMN last_used_at INTEGER;

ALTER TABLE sessions ADD COLUMN client_label TEXT;

ALTER TABLE sessions ADD COLUMN client_country TEXT;

ALTER TABLE sessions ADD COLUMN ephemeral INTEGER NOT NULL DEFAULT 0 CHECK (ephemeral IN (0, 1));
