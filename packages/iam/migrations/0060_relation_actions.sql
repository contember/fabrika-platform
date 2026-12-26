-- An action held through a relation only (ADR-0103): a role gives it through `via`, so a person holds it where a row of
-- the application names them, and no grant, policy or key carries it. NULL is an action a grant may name, as before.
ALTER TABLE app_actions ADD COLUMN held TEXT CHECK (held IS NULL OR held = 'relation');
