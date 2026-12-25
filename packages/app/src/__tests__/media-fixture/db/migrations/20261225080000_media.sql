CREATE TABLE media (
	id TEXT PRIMARY KEY,
	workspace_id TEXT NOT NULL,
	recording TEXT REFERENCES fabrika_files (id),
	original TEXT REFERENCES fabrika_files (id),
	clip TEXT REFERENCES fabrika_files (id),
	version INTEGER NOT NULL,
	UNIQUE (id, workspace_id)
) STRICT;
CREATE INDEX media_recording ON media (recording);
CREATE INDEX media_original ON media (original);
CREATE INDEX media_clip ON media (clip);
