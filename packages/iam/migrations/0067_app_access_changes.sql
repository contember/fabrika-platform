-- When a person's access to each application last ended or came back (ADR-0111). SQLite/D1 dialect;
-- `../migrations-postgres/0067_app_access_changes.sql` states the same outcome.
--
-- One row per application and person whose access IAM changed: a grant removed, a role withdrawn, the person disabled,
-- enabled or erased. The transaction that changes the access writes it. It has no foreign key on purpose: it is what
-- still says that an erased person, or one whose last grant is gone, was ever a person of the application. A living
-- person's row stays; an erased one's goes 30 days after the erasure. Empty for every change before this file: who left
-- before it stays unknown.
CREATE TABLE app_access_changes (
	app          TEXT NOT NULL,
	principal_id TEXT NOT NULL,
	changed_at   INTEGER NOT NULL,
	PRIMARY KEY (app, principal_id)
);
CREATE INDEX idx_app_access_changes_time ON app_access_changes(app, changed_at);
-- A grant given, or one that expires, writes no row above, so the same reader also looks for the application's grants
-- created or expired since. The first index serves every other read of one application's grants as well.
CREATE INDEX idx_grants_app_created ON grants(app, created_at);
CREATE INDEX idx_grants_app_expiry ON grants(app, expires_at) WHERE expires_at IS NOT NULL;
-- The job that hears of those changes (`memberChanges: true` on its declaration, read from the approved artifact). IAM
-- answers `memberChanges` to that job's token alone. 0 for every other job, a webhook, a public procedure and a consumer.
ALTER TABLE app_workloads ADD COLUMN member_changes INTEGER NOT NULL DEFAULT 0 CHECK (member_changes = 0 OR kind = 'job');
