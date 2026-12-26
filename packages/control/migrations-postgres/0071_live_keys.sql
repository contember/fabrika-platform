-- The keys of each application environment whose approved contract declares live connections (ADR-0105): 32 random bytes
-- sealed in the vault under `platform:live-key:<app>@<env>:<key id>`. One key is current (`retired_at` NULL); a retired one
-- stays handed for 30 days, so a page that holds a grant signed with it keeps hearing of changes.
CREATE TABLE app_env_live_keys (
	app_id     TEXT NOT NULL,
	env        TEXT NOT NULL,
	key_id     TEXT NOT NULL,
	value_ref  TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	retired_at INTEGER,
	PRIMARY KEY (app_id, env, key_id),
	FOREIGN KEY (app_id, env) REFERENCES app_envs(app_id, env) ON DELETE CASCADE
);
