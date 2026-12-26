import { describe, expect, test } from 'bun:test'
import { principalStatus } from '../db'
import type { StoredPasswordHash } from '../password-crypto'
import { createHarness } from './helpers/harness'

const STORED: StoredPasswordHash = {
	algorithm: 'pbkdf2-sha256',
	parameters: '{"iterations":600000,"outputBytes":32}',
	salt: '00112233445566778899aabbccddeeff',
	passwordHash: '00'.repeat(32),
}

function future(seconds = 3600): number {
	return Math.floor(Date.now() / 1000) + seconds
}

describe('password persistence', () => {
	test('keeps explicit pending state when an enrollment token expires or is superseded', async () => {
		const h = createHarness()
		const principal = await h.repositories.principals.inviteUser('pending@example.com')
		expect(principalStatus(principal)).toBe('invited')

		await h.repositories.passwords.enableEnrollment(principal.id)
		await h.repositories.passwords.issueActionToken({
			principalId: principal.id,
			purpose: 'enrollment',
			tokenHash: 'old-token-hash',
			expiresAt: future(-1),
		})
		expect(await h.repositories.passwords.completeAction({ tokenHash: 'old-token-hash', purpose: 'enrollment', password: STORED })).toBeNull()
		expect((await h.repositories.passwords.getAccount(principal.id))?.state).toBe('pending')

		await h.repositories.passwords.issueActionToken({
			principalId: principal.id,
			purpose: 'enrollment',
			tokenHash: 'new-token-hash',
			expiresAt: future(),
		})
		expect((await h.repositories.passwords.getAccount(principal.id))?.state).toBe('pending')
	})

	test('completes an action once, activates the principal, and stores only verifier material', async () => {
		const h = createHarness()
		const principal = await h.repositories.principals.inviteUser('enroll@example.com')
		await h.repositories.passwords.enableEnrollment(principal.id)
		await h.repositories.passwords.issueActionToken({
			principalId: principal.id,
			purpose: 'enrollment',
			tokenHash: 'enrollment-hash',
			expiresAt: future(),
		})

		expect(await h.repositories.passwords.completeAction({ tokenHash: 'enrollment-hash', purpose: 'enrollment', password: STORED }))
			.toMatchObject({ principalId: principal.id })
		expect(
			await h.repositories.passwords.completeAction({
				tokenHash: 'enrollment-hash',
				purpose: 'enrollment',
				password: { ...STORED, passwordHash: 'ff' },
			}),
		)
			.toBeNull()
		expect((await h.repositories.passwords.getAccount(principal.id))?.state).toBe('enabled')
		expect((await h.repositories.passwords.getCredential(principal.id))?.password_hash).toBe(STORED.passwordHash)
		expect(principalStatus((await h.repositories.principals.getPrincipalById(principal.id))!)).toBe('active')
	})

	test('password replacement revokes password sessions and preserves OIDC sessions', async () => {
		const h = createHarness()
		const principal = await h.repositories.principals.createUser('oidc-sub', 'hybrid@example.com')
		await h.repositories.passwords.upsertCredential(principal.id, STORED)
		await h.repositories.sessions.createSession({
			tokenHash: 'password-session',
			principalId: principal.id,
			authenticationMethod: 'password',
			expiresAt: future(),
		})
		await h.repositories.sessions.createSession({
			tokenHash: 'oidc-session',
			principalId: principal.id,
			idpSub: 'oidc-sub',
			authenticationMethod: 'oidc',
			expiresAt: future(),
		})

		await h.repositories.passwords.upsertCredential(principal.id, { ...STORED, passwordHash: '11'.repeat(32) })
		expect(await h.repositories.sessions.getActiveSessionByHash('password-session')).toBeNull()
		expect(await h.repositories.sessions.getActiveSessionByHash('oidc-session')).not.toBeNull()
	})

	test('login lookup matches any spelling of one mailbox, and a second principal for it is refused', async () => {
		const h = createHarness()
		const first = await h.repositories.principals.createUser('sub-first', 'Alice@example.com')
		// The mailbox is what is stored; the spelling the IdP sent survives as the label.
		expect(first.email).toBe('alice@example.com')
		expect(first.label).toBe('Alice@example.com')
		await h.repositories.passwords.upsertCredential(first.id, STORED)
		expect((await h.repositories.passwords.lookupLogin(' alice@EXAMPLE.com ')).status).toBe('found')

		// A case variant is the SAME human, so the database refuses it rather than producing the
		// permanently-ambiguous pair that used to break password sign-in for both.
		await expect(h.repositories.principals.createUser('sub-second', 'alice@example.com')).rejects.toThrow()
		expect((await h.repositories.passwords.lookupLogin('ALICE@example.com')).status).toBe('found')
	})

	test('a non-ASCII mailbox resolves through the stored value, not the engine LOWER()', async () => {
		// SQLite folds ASCII only where Postgres folds all of Unicode. Pinned on both backends (the
		// Postgres twin is in postgres-schema.test.ts) so the two can never answer differently again.
		const h = createHarness()
		const principal = await h.repositories.principals.createUser('sub-jose', 'JOSÉ@example.com')
		expect(principal.email).toBe('josé@example.com')
		await h.repositories.passwords.upsertCredential(principal.id, STORED)
		expect((await h.repositories.passwords.lookupLogin('José@example.com')).status).toBe('found')
		await expect(h.repositories.principals.inviteUser('josé@example.com')).rejects.toThrow()
	})

	test('records failures atomically at the threshold and clears them after success', async () => {
		const h = createHarness()
		const input = { loginKeyHash: 'email-hash', windowSeconds: 300, maxAttempts: 3, blockSeconds: 600 }
		expect((await h.repositories.passwords.recordLoginFailure(input)).attempt_count).toBe(1)
		expect((await h.repositories.passwords.recordLoginFailure(input)).attempt_count).toBe(2)
		const blocked = await h.repositories.passwords.recordLoginFailure(input)
		expect(blocked.attempt_count).toBe(3)
		expect(blocked.blocked_until).toBeGreaterThan(Math.floor(Date.now() / 1000))

		const stillBlocked = await h.repositories.passwords.recordLoginFailure(input)
		expect(stillBlocked.attempt_count).toBe(3)
		await h.repositories.passwords.clearLoginFailures(input.loginKeyHash)
		expect(await h.repositories.passwords.getLoginThrottle(input.loginKeyHash)).toBeNull()
	})

	test('a concurrent burst loses no increment — every caller sees a count of its own', async () => {
		// What lets the per-client bucket decide admission from its own RETURNING row (auth/routes.ts):
		// the check IS the increment. If two callers could observe the same count, a burst would cross the
		// limit before any of them recorded an attempt. The Postgres twin, on real concurrent connections,
		// is in postgres-schema.test.ts.
		const h = createHarness()
		const input = { loginKeyHash: 'burst', windowSeconds: 300, maxAttempts: 1_000, blockSeconds: 600 }
		const rows = await Promise.all(Array.from({ length: 50 }, () => h.repositories.passwords.recordLoginFailure(input)))
		expect(rows.map((row) => row.attempt_count).sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_u, i) => i + 1))
	})

	test('prunes expired action tokens and stale throttle rows', async () => {
		const h = createHarness()
		const principal = await h.repositories.principals.inviteUser('cleanup@example.com')
		await h.repositories.passwords.enableEnrollment(principal.id)
		await h.repositories.passwords.issueActionToken({
			principalId: principal.id,
			purpose: 'enrollment',
			tokenHash: 'expired-action',
			expiresAt: 100,
		})
		await h.repositories.passwords.issueActionToken({
			principalId: principal.id,
			purpose: 'reset',
			tokenHash: 'current-action',
			expiresAt: 300,
		})
		await h.repositories.passwords.recordLoginFailure({
			loginKeyHash: 'stale-throttle',
			windowSeconds: 60,
			maxAttempts: 3,
			blockSeconds: 60,
		})
		h.sqlite.run("UPDATE password_login_throttles SET updated_at = 100, blocked_until = NULL WHERE login_key_hash = 'stale-throttle'")

		expect(await h.repositories.passwords.pruneActionTokens(200)).toBe(1)
		expect(await h.repositories.passwords.inspectActionToken('expired-action', 'enrollment')).toBeNull()
		expect((await h.repositories.passwords.getAccount(principal.id))?.state).toBe('pending')
		expect(await h.repositories.passwords.pruneLoginThrottles(200)).toBe(1)
		expect(await h.repositories.passwords.getLoginThrottle('stale-throttle')).toBeNull()
	})
})
