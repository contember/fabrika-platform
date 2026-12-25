-- Postgres twin of ../migrations/0071_app_env_mcp.sql; see that file for the model. The outcome is identical.
ALTER TABLE app_envs ADD COLUMN mcp TEXT NOT NULL DEFAULT 'off';
