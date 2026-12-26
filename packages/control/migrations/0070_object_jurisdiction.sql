-- The jurisdiction an environment's Durable Objects were created in (ADR-0113), beside the pointer to them (0023).
--
-- A jurisdiction is part of an object's id: the same name in another one is another object, with an empty database. So
-- the first deploy that creates the objects records it here before it runs, every later one is handed it, and it never
-- changes, whatever the installation's setting says since. NULL: none recorded. An environment deployed before the
-- setting keeps NULL and its objects stay where they are; an installation without the setting never writes it.
ALTER TABLE app_env_application_objects ADD COLUMN jurisdiction TEXT;
