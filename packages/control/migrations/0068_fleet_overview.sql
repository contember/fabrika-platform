-- The fleet overview: who to ask about an application, and the framework each environment runs.
--
-- `apps.owner_id` is an IAM principal id; it grants nothing and no check reads it. An application from before has none.
--
-- `app_envs.published_framework` repeats the `framework` of `published_snapshot_json`, which holds up to 1.5 MB, so a
-- read across the installation never loads the snapshots. A publication writes both. NULL while nothing is published,
-- and for a snapshot published before snapshots named their release.
ALTER TABLE apps ADD COLUMN owner_id TEXT;
ALTER TABLE app_envs ADD COLUMN published_framework TEXT;
UPDATE app_envs SET published_framework = json_extract(published_snapshot_json, '$.framework') WHERE published_snapshot_json IS NOT NULL;
