-- What the relay forwarded, written by its steps.
CREATE TABLE forwards (
	id TEXT PRIMARY KEY,
	path TEXT NOT NULL,
	status INTEGER NOT NULL,
	created_by TEXT NOT NULL
) STRICT;
