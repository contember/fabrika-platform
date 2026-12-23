-- The fleet overview: who to ask about an application, and the framework each environment runs.
--
-- `apps.owner_id` is an IAM principal id; it grants nothing and no check reads it. An application from before has none.
--
-- `app_envs.published_framework` repeats the `framework` of `published_snapshot_json`, which holds up to 1.5 MB, so a
-- read across the installation never loads the snapshots. A publication writes both, and names itself in
-- `published_framework_run_id`: a Control from before this file publishes without either, so the framework is the
-- published one only while that run is `published_run_id`. NULL while nothing is published, and for a snapshot published
-- before snapshots named their release.
--
-- Postgres refuses to read any field of JSON that escapes a NUL or half a surrogate pair anywhere, which a contract's
-- text may. Reading each `\u` as `\n` keeps the document valid, and a release has no escape to lose.
ALTER TABLE apps ADD COLUMN owner_id TEXT;
ALTER TABLE app_envs ADD COLUMN published_framework TEXT;
ALTER TABLE app_envs ADD COLUMN published_framework_run_id TEXT;
UPDATE app_envs SET published_framework = replace(published_snapshot_json, '\u', '\n')::jsonb ->> 'framework',
	published_framework_run_id = published_run_id
WHERE published_snapshot_json IS NOT NULL;
