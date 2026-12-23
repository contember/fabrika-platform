-- The storage of each environment's published snapshot, beside its framework (0068), for the fleet overview.
--
-- `app_envs.published_storage` repeats the `storage` of `published_snapshot_json` (`postgres` for an application on
-- Postgres through Hyperdrive on Cloudflare), so a read across the installation never loads the snapshots. A publication
-- writes it with `published_framework`, under the same `published_framework_run_id`: a Control from before this file
-- publishes without it, so it is the published one only while that run is `published_run_id`. NULL while nothing is
-- published, and for a snapshot that names no storage: the provider's default.
--
-- Postgres refuses to read any field of JSON that escapes a NUL or half a surrogate pair anywhere, which a contract's
-- text may. Reading each `\u` as `\n` keeps the document valid, and a storage has no escape to lose.
ALTER TABLE app_envs ADD COLUMN published_storage TEXT;
UPDATE app_envs SET published_storage = replace(published_snapshot_json, '\u', '\n')::jsonb ->> 'storage'
WHERE published_snapshot_json IS NOT NULL;
