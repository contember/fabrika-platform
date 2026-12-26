-- Signing in with an e-mailed link or code (ADR-0102). SQLite/D1 dialect;
-- `../migrations-postgres/0058_email_sign_in.sql` states the same outcome.
--
-- `principals.email_sign_in_at` is when the person was allowed to sign in from their mailbox; NULL is "not allowed",
-- which every row before this file stays. Enabling the method on the installation sets it for nobody.
ALTER TABLE principals ADD COLUMN email_sign_in_at INTEGER;

-- The name an application addresses the invited person by on the invitation's page and in its mail. It belongs to the
-- invitation alone and never becomes a principal's label.
ALTER TABLE membership_invitations ADD COLUMN recipient_name TEXT;

-- One request for a sign-in mail. Its link and its code spend the same row: `consumed_at` is written by one guarded
-- UPDATE, so one of them opens one session.
--
-- `token_hash` is the link's token and `browser_hash` the attempt cookie of the browser that asked, SHA-256 each. The
-- code is not stored: IAM derives it from the row's id under a key of its own, because a plain hash of six digits is
-- found at once in a leaked database. `principal_id` is written after the request was answered and stays NULL for an
-- address nobody may sign in with, whose row keeps only the address' hash. A request that a newer one of the same
-- browser replaced, or a revocation, ends by an `expires_at` moved back to `created_at`.
CREATE TABLE email_sign_in_attempts (
	id            TEXT NOT NULL PRIMARY KEY,
	email_hash    TEXT NOT NULL,
	principal_id  TEXT REFERENCES principals(id) ON DELETE CASCADE,
	-- An invitation to accept once this attempt signed the person in.
	invitation_id TEXT REFERENCES membership_invitations(id) ON DELETE SET NULL,
	token_hash    TEXT NOT NULL UNIQUE,
	browser_hash  TEXT NOT NULL,
	app           TEXT,
	return_url    TEXT,
	locale        TEXT,
	-- The browser's family and system, for the page that says where the request came from, never the whole user agent.
	client_label  TEXT,
	-- The person said the computer is not theirs, so the session is short and the browser is not remembered.
	ephemeral     INTEGER NOT NULL DEFAULT 0 CHECK (ephemeral IN (0, 1)),
	code_attempts INTEGER NOT NULL DEFAULT 0,
	created_at    INTEGER NOT NULL,
	expires_at    INTEGER NOT NULL,
	consumed_at   INTEGER,
	consumed_by   TEXT CHECK (consumed_by IN ('link', 'code')),
	CHECK ((consumed_at IS NULL) = (consumed_by IS NULL))
);
CREATE INDEX idx_email_sign_in_attempts_browser ON email_sign_in_attempts(browser_hash) WHERE consumed_at IS NULL;
CREATE INDEX idx_email_sign_in_attempts_principal ON email_sign_in_attempts(principal_id) WHERE principal_id IS NOT NULL;
-- Taking a person's sign-ins away ends the requests for their address that nobody was named on yet.
CREATE INDEX idx_email_sign_in_attempts_unnamed ON email_sign_in_attempts(email_hash) WHERE principal_id IS NULL;
-- An invitation's own deletion looks its attempts up.
CREATE INDEX idx_email_sign_in_attempts_invitation ON email_sign_in_attempts(invitation_id) WHERE invitation_id IS NOT NULL;
CREATE INDEX idx_email_sign_in_attempts_expires ON email_sign_in_attempts(expires_at);
