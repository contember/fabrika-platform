-- An action an agent's grant holds only when it names it (ADR-0109): the device page shows it unchecked, and a grant that
-- names no action does not hold it, one given before the application asked included. NULL is any other action, as before.
ALTER TABLE app_actions ADD COLUMN consent TEXT CHECK (consent IS NULL OR consent = 'explicit');

-- What the person answered about such actions when they gave the grant, as JSON arrays of action names. `named_actions` are
-- those a client that takes its scopes whole was allowed by name: its scopes come from the installation's configuration, which
-- may name more later. `withheld_actions` are those the grant was given without, which it does not hold when the application
-- stops asking either. NULL, as in every grant given before, is none. The device attempt carries both from the approval to
-- the grant.
ALTER TABLE oauth_grants ADD COLUMN named_actions TEXT;
ALTER TABLE oauth_grants ADD COLUMN withheld_actions TEXT;
ALTER TABLE oauth_device_authorizations ADD COLUMN named_actions TEXT;
ALTER TABLE oauth_device_authorizations ADD COLUMN withheld_actions TEXT;
