-- ADR-0083 §8, ADR-0113 §5: a request a person made in the console (`requester_credential` `console`), for a kind nobody
-- carries out directly (`everyoneAsks`).
ALTER TABLE approval_requests DROP CONSTRAINT approval_requests_requester_credential_check;
ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_requester_credential_check
	CHECK (requester_credential IN ('oauth', 'key', 'console'));
