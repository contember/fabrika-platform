-- What the relay forwarded, written by its steps.
create table forwards (
	id uuid primary key,
	path text not null,
	status integer not null,
	created_by text not null
);
