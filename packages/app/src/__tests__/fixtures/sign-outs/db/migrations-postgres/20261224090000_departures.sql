-- What the application remembers of a sign-out it asked for.
CREATE TABLE departures (
	id text PRIMARY KEY,
	request_id text NOT NULL,
	person_id text NOT NULL,
	state text NOT NULL,
	confirmed_at integer
);
