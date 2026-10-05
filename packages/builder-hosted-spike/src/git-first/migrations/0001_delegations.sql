CREATE TABLE builder_git_delegations (
 id TEXT PRIMARY KEY,
 actor TEXT NOT NULL,
 binding_id TEXT NOT NULL,
 operation_id TEXT NOT NULL,
 purpose TEXT NOT NULL,
 generation INTEGER NOT NULL,
 identity TEXT NOT NULL,
 status TEXT NOT NULL,
 delegation_id TEXT,
 expires_at INTEGER,
 UNIQUE (actor, binding_id, operation_id, purpose, generation)
);
