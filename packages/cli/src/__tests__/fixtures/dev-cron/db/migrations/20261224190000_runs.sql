-- One row for each run of a job.
CREATE TABLE runs (
	id UUID PRIMARY KEY,
	job TEXT NOT NULL
);
