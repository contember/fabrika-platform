-- A task lies in a project and names the team that works on it; a team member row names a principal at a team.
CREATE TABLE people (
	id TEXT PRIMARY KEY,
	principal_id TEXT NOT NULL,
	nickname TEXT NOT NULL,
	state TEXT NOT NULL DEFAULT 'active'
) STRICT;
CREATE TABLE teams (
	id TEXT PRIMARY KEY
) STRICT;
CREATE TABLE team_members (
	id TEXT PRIMARY KEY,
	team_id TEXT NOT NULL REFERENCES teams (id),
	principal_id TEXT NOT NULL
) STRICT;
CREATE INDEX team_members_principal ON team_members (principal_id, team_id);
CREATE TABLE projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	version INTEGER NOT NULL
) STRICT;
CREATE TABLE attachments (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects (id),
	file TEXT NOT NULL REFERENCES fabrika_files (id),
	-- Judged at COMMIT, so a request that names a missing project here fails there and not at its insert.
	filed_under TEXT REFERENCES projects (id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX attachments_file ON attachments (file);
CREATE TABLE passes (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects (id),
	principal_id TEXT NOT NULL,
	valid_until TEXT NOT NULL
) STRICT;
CREATE VIEW active_passes AS
	SELECT project_id, principal_id FROM passes WHERE valid_until > strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
CREATE TABLE tasks (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects (id),
	team_id TEXT REFERENCES teams (id),
	title TEXT NOT NULL,
	version INTEGER NOT NULL
) STRICT;
INSERT INTO people (id, principal_id, nickname) VALUES ('h1', 'member', 'Ann'), ('h2', 'outsider', 'Bo'), ('h3', 'guest', 'Gil'), ('h4', 'leaver', 'Lee');
INSERT INTO teams (id) VALUES ('t1'), ('t2');
INSERT INTO team_members (id, team_id, principal_id) VALUES ('m1', 't1', 'member');
INSERT INTO projects (id, name, version) VALUES ('p1', 'one', 1), ('p2', 'two', 1);
INSERT INTO tasks (id, project_id, team_id, title, version) VALUES ('k1', 'p1', 't1', 'first', 1), ('k2', 'p2', 't2', 'second', 1);
