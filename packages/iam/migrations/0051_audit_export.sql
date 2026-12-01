-- The export of `auth_log` and `audit_events` to a sink outside the database (`src/audit-export/`). SQLite/D1 dialect;
-- `../migrations-postgres/0051_audit_export.sql` states the same outcome.
--
-- `export_seq` is the row's place in the export, which the one exporter holding the lease assigns after the row has
-- committed, so a row that commits late gets a later number instead of one the export already passed. NULL until then,
-- and for good where no sink is configured (the Worker never exports). `audit_export_state` is one row: the configured
-- sink, the highest number assigned and the highest the sink holds, and the exporter's lease. No upgrade step is needed:
-- an installation that names a sink exports every row it still keeps, oldest first.
ALTER TABLE auth_log ADD COLUMN export_seq INTEGER;
ALTER TABLE audit_events ADD COLUMN export_seq INTEGER;
CREATE INDEX idx_auth_log_unexported ON auth_log(id) WHERE export_seq IS NULL;
CREATE INDEX idx_audit_unexported ON audit_events(id) WHERE export_seq IS NULL;
CREATE UNIQUE INDEX idx_auth_log_export_seq ON auth_log(export_seq) WHERE export_seq IS NOT NULL;
CREATE UNIQUE INDEX idx_audit_export_seq ON audit_events(export_seq) WHERE export_seq IS NOT NULL;

CREATE TABLE audit_export_state (
	id          INTEGER PRIMARY KEY CHECK (id = 1),
	sink        TEXT,                      -- the configured sink's identity; NULL: no export, retention prunes freely
	sequenced   INTEGER NOT NULL DEFAULT 0, -- the highest `export_seq` assigned
	exported    INTEGER NOT NULL DEFAULT 0, -- the highest `export_seq` the sink holds
	holder      TEXT,                      -- the process that holds the lease
	lease_until INTEGER NOT NULL DEFAULT 0  -- unix seconds
);
INSERT INTO audit_export_state (id) VALUES (1);
