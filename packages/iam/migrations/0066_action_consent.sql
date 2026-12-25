-- An action an agent's grant holds only when it names it (ADR-0109): the device page shows it unchecked, and a grant that
-- names no action does not hold it, one given before the application asked included. NULL is any other action, as before.
ALTER TABLE app_actions ADD COLUMN consent TEXT CHECK (consent IS NULL OR consent = 'explicit');
