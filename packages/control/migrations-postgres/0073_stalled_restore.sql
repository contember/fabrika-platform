-- How many maintenance passes began without progress since a restore last recorded any (ADR-0070 §9).
--
-- A step the object never answers was repeated without end, with the environment read-only. After a set number of such
-- passes Control opens the original. `stalled_at` is the digest of the recorded progress the count belongs to; a restore
-- that runs during the upgrade starts at 0.
ALTER TABLE app_env_restores ADD COLUMN stalled_passes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE app_env_restores ADD COLUMN stalled_at TEXT;
