-- Where the request that wrote an `auth_log` or `audit_events` row came from: the client's IP address and the
-- `User-Agent` it sent. SQLite/D1 dialect; `../migrations-postgres/0050_request_client.sql` states the same outcome.
--
-- `client_ip` is the address the composition's ingress wrote in the one header its root names
-- (`src/client-address.ts`), never a forwarding header a caller can write; NULL where the composition cannot see its
-- clients, where the request did not prove the proxy sent it, and on every row written before this file. `user_agent`
-- is the caller's own word, bounded and stripped of control characters. No upgrade step is needed.
ALTER TABLE auth_log ADD COLUMN client_ip TEXT;
ALTER TABLE auth_log ADD COLUMN user_agent TEXT;
ALTER TABLE audit_events ADD COLUMN client_ip TEXT;
ALTER TABLE audit_events ADD COLUMN user_agent TEXT;
