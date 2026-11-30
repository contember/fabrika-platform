-- The Web Push (VAPID) keys of each application environment whose approved contract declares notifications (ADR-0088
-- §9): a P-256 pair, its private key sealed in the vault under `platform:push-key:<app>@<env>:<key id>`, its public key
-- here, since the page and the push services see it anyway. One key is current (`retired_at` NULL); a retired one stays
-- handed for 30 days, so the sender signs the subscriptions made with it until the page replaces them.
CREATE TABLE app_env_push_keys (
	app_id     TEXT NOT NULL,
	env        TEXT NOT NULL,
	key_id     TEXT NOT NULL,
	value_ref  TEXT NOT NULL,
	public_key TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	retired_at INTEGER,
	PRIMARY KEY (app_id, env, key_id),
	FOREIGN KEY (app_id, env) REFERENCES app_envs(app_id, env) ON DELETE CASCADE
);
