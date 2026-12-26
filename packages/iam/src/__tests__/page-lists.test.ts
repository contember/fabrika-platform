// The reads behind an admin list's page: `limit` admits 200 rows, and D1 binds 100 values to a statement at most, which the
// harness enforces as D1 does.

import { expect, test } from 'bun:test'
import { createHarness, seedGrant, seedService, seedUser } from './helpers/harness'

const PAGE = 200

test('the rows of a full page of 200 are read in one statement', async () => {
	const h = createHarness()
	const { grants, credentials, sessions, terminals } = h.repositories
	const keys = Array.from({ length: PAGE }, (_, index) => seedService(h.sqlite, { commonName: `key-${index}` }))
	for (const id of keys) {
		seedGrant(h.sqlite, id, 'admin')
		h.sqlite.run('INSERT INTO credentials (id, token_hash, principal_id, created_at) VALUES (?, ?, ?, 1)', [`c-${id}`, `hash-${id}`, id])
		h.sqlite.run("INSERT INTO credential_grants (credential_id, action) VALUES (?, 'notes.read')", [`c-${id}`])
		h.sqlite.run("INSERT INTO terminals (principal_id, label, token_hash, session_ttl, created_at) VALUES (?, 'Entrance', ?, 600, 1)", [
			id,
			`hash-${id}`,
		])
		h.sqlite.run("INSERT INTO terminal_asserters (terminal_id, app, ceiling) VALUES (?, 'kiosk', '[]')", [id])
	}
	expect(new Set((await grants.listGrantsFor(keys)).map((row) => row.principal_id))).toEqual(new Set(keys))
	expect(new Set((await credentials.listLiveCredentialsFor(keys)).map((row) => row.principal_id))).toEqual(new Set(keys))
	expect(await credentials.getCredentialGrantsFor(keys.map((id) => `c-${id}`))).toHaveLength(PAGE)
	expect((await terminals.listAssertersFor(keys)).size).toBe(PAGE)

	const person = seedUser(h.sqlite, { sub: 'ada', email: 'ada@example.test' })
	const parents = Array.from({ length: PAGE }, (_, index) => `s-${index}`)
	const session = (id: string, app: string | null, parent: string | null) =>
		h.sqlite.run(
			`INSERT INTO sessions (id, token_hash, principal_id, idp_sub, authentication_method, created_at, expires_at, app, parent_session_id)
			VALUES (?, ?, ?, 'ada', 'oidc', 1, 2, ?, ?)`,
			[id, `hash-${id}`, person, app, parent],
		)
	for (const id of parents) {
		session(id, null, null)
		session(`${id}-app`, 'notes', id)
	}
	expect(new Set((await sessions.listChildren(parents)).map((row) => row.parent_session_id))).toEqual(new Set(parents))
	h.sqlite.close()
})
