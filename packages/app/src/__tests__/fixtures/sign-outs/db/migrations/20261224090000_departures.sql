-- What the application remembers of a sign-out it asked for.
CREATE TABLE departures (
	id TEXT PRIMARY KEY,
	request_id TEXT NOT NULL,
	person_id TEXT NOT NULL,
	state TEXT NOT NULL,
	confirmed_at INTEGER
) STRICT;
