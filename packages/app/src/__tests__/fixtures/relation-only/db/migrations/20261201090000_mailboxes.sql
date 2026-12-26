-- A project holds mailboxes; a mailbox names its owner, and a message lies in it.
CREATE TABLE projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL
) STRICT;
CREATE TABLE mailboxes (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects (id),
	owner_id TEXT NOT NULL,
	address TEXT NOT NULL,
	UNIQUE (id, project_id)
) STRICT;
CREATE TABLE messages (
	id TEXT PRIMARY KEY,
	mailbox_id TEXT NOT NULL,
	project_id TEXT NOT NULL,
	subject TEXT NOT NULL,
	FOREIGN KEY (mailbox_id, project_id) REFERENCES mailboxes (id, project_id)
) STRICT;
INSERT INTO projects (id, name) VALUES ('p1', 'one'), ('p2', 'two');
INSERT INTO mailboxes (id, project_id, owner_id, address) VALUES
	('m-eva', 'p1', 'user:eva', 'eva@example.test'),
	('m-klara', 'p1', 'user:klara', 'klara@example.test'),
	('m-eva-2', 'p2', 'user:eva', 'eva-two@example.test');
INSERT INTO messages (id, mailbox_id, project_id, subject) VALUES
	('x1', 'm-eva', 'p1', 'for eva'),
	('x2', 'm-klara', 'p1', 'for klara');
