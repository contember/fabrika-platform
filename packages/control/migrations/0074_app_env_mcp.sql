-- Which clients an environment serves its application's MCP tools to at `/mcp` (ADR-0109): `off` none, `cli` an agent
-- signed in on the command line. The upgrade turns no tools on. No CHECK names the values: a later release may add one,
-- and Control reads a value it does not know as `off`.
ALTER TABLE app_envs ADD COLUMN mcp TEXT NOT NULL DEFAULT 'off';
