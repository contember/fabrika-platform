-- Signing in by mail asks for the open invitations of an address nobody here holds (ADR-0102). The unique index of open
-- invitations begins with the application, so it cannot answer that.
CREATE INDEX idx_membership_invitations_open_email ON membership_invitations(email) WHERE accepted_at IS NULL AND revoked_at IS NULL;
