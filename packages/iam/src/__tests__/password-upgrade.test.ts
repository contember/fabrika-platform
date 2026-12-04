/**
 * The password UPGRADE path (TEST-8): how a PBKDF2 verifier an older release wrote becomes Argon2id without asking
 * anyone to change a password (ADR-0020, "Password verifiers").
 *
 *   1. `verify` returns `{ valid: true, needsRehash: true }` for a legacy verifier, a short salt included, and still
 *      verifies it correctly.
 *   2. A real login against such a verifier SUCCEEDS, replaces it with an Argon2id one, records the rehash, and ends no
 *      session: the password is the same.
 *   3. A rehash that fails does not fail the login; the next login retries it.
 *   4. The replacement is a compare-and-swap, so a password changed between the login's read and its write stays.
 */

import { SESSION_COOKIE } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { handleAuth } from '../auth/routes'
import type { RequestContext } from '../env'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { ARGON2ID_ALGORITHM, PasswordHashing, PBKDF2_SHA256_ALGORITHM } from '../password-crypto'
import { hashToken } from '../secret'
import { createHarness, type Harness, seedUser } from './helpers/harness'

const ISSUER = 'http://localhost:18191'
const AUTH_ENV = { FABRIKA_IAM_SIGNING_KEYS: '', ENVIRONMENT: 'local' }
const PASSWORD = 'a perfectly reasonable long password'

class TestContext implements RequestContext {
	readonly pending: Promise<unknown>[] = []
	readonly waitUntil = (promise: Promise<unknown>): void => {
		this.pending.push(promise)
	}
	async drain(): Promise<void> {
		await Promise.all(this.pending)
	}
}

/** Derive a verifier with DELIBERATELY legacy parameters, the way an older release would have. */
async function legacyVerifier(password: string, options: { iterations?: number; saltBytes?: number } = {}) {
	const iterations = options.iterations ?? 1_000
	const saltBytes = options.saltBytes ?? 16
	const salt = crypto.getRandomValues(new Uint8Array(saltBytes))
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
	const bits = await crypto.subtle.deriveBits(
		{ name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
		key,
		256,
	)
	const hex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
	return {
		algorithm: PBKDF2_SHA256_ALGORITHM,
		parameters: JSON.stringify({ iterations, outputBytes: 32 }),
		salt: hex(salt),
		passwordHash: hex(new Uint8Array(bits)),
	}
}

describe('the upgrade path of a legacy verifier', () => {
	test('fewer iterations or a short salt verify correctly and ask for a rehash', async () => {
		const hasher = new PasswordHashing(BUN_PASSWORD_HASHING)

		expect(await hasher.verify(PASSWORD, await legacyVerifier(PASSWORD, { iterations: 1_000 }))).toEqual({ valid: true, needsRehash: true })
		expect(await hasher.verify(PASSWORD, await legacyVerifier(PASSWORD, { iterations: 1_000, saltBytes: 8 }))).toEqual({
			valid: true,
			needsRehash: true,
		})
		// A WRONG password against a legacy verifier is invalid and asks for nothing: a rehash request must never be a side
		// channel that says "this verifier is old" to someone who cannot log in.
		expect(await hasher.verify('wrong password entirely', await legacyVerifier(PASSWORD))).toEqual({ valid: false, needsRehash: false })
	})

	test('a verifier written by the CURRENT hasher asks for nothing', async () => {
		const hasher = new PasswordHashing(BUN_PASSWORD_HASHING)
		expect(await hasher.verify(PASSWORD, await hasher.hash(PASSWORD))).toEqual({ valid: true, needsRehash: false })
	})
})

describe('a login against a legacy verifier upgrades it in place', () => {
	async function setup(): Promise<{ h: Harness; principal: string; services: ReturnType<Harness['makeServices']> }> {
		const h = createHarness()
		const services = h.makeServices({
			issuer: ISSUER,
			authentication: { oidc: true, password: true },
			passwordHasher: new PasswordHashing(BUN_PASSWORD_HASHING),
		})
		const principal = seedUser(h.sqlite, { sub: 'sub-upgrade', email: 'upgrade@example.test' })
		await h.repositories.passwords.upsertCredential(principal, await legacyVerifier(PASSWORD, { iterations: 1_000 }))
		return { h, principal, services }
	}

	test('login succeeds, the verifier becomes Argon2id, and every other session stays', async () => {
		const { h, principal, services } = await setup()

		// Two sessions that already exist: one from a password login, one from OIDC. The rehash proves the same password
		// under a stronger algorithm; nothing about the person changed, so neither session ends.
		const passwordSession = await hashToken('existing-password-session')
		await h.repositories.sessions.createSession({
			tokenHash: passwordSession,
			principalId: principal,
			authenticationMethod: 'password',
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
		})
		const oidcSession = await hashToken('existing-oidc-session')
		await h.repositories.sessions.createSession({
			tokenHash: oidcSession,
			principalId: principal,
			idpSub: 'sub-upgrade',
			authenticationMethod: 'oidc',
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
		})

		const before = await h.repositories.passwords.lookupLogin('upgrade@example.test')
		if (before.status !== 'found' || before.credential === undefined) throw new Error('expected a stored credential')
		expect(before.credential.algorithm).toBe(PBKDF2_SHA256_ALGORITHM)
		expect(JSON.parse(before.credential.parameters)).toEqual({ iterations: 1_000, outputBytes: 32 })

		const ctx = new TestContext()
		const response = await handleAuth(
			new Request(`${ISSUER}/auth/login`, {
				method: 'POST',
				headers: {
					Origin: ISSUER,
					'Sec-Fetch-Site': 'same-origin',
					'Content-Type': 'application/x-www-form-urlencoded',
					'CF-Connecting-IP': '192.0.2.10',
				},
				body: new URLSearchParams({ email: 'upgrade@example.test', password: PASSWORD }),
			}),
			services,
			AUTH_ENV,
			ctx,
		)
		await ctx.drain()

		// The login itself works — an upgrade must be invisible to the person signing in.
		expect(response.status).toBe(302)
		expect(response.headers.getSetCookie().some((header) => header.startsWith(`${SESSION_COOKIE}=`))).toBe(true)

		// The verifier was rewritten with Argon2id at the current cost and a fresh salt, and the rehash recorded.
		const after = await h.repositories.passwords.lookupLogin('upgrade@example.test')
		if (after.status !== 'found' || after.credential === undefined) throw new Error('expected a stored credential')
		expect(after.credential.algorithm).toBe(ARGON2ID_ALGORITHM)
		expect(JSON.parse(after.credential.parameters)).toEqual({ memoryKiB: 19_456, iterations: 2, parallelism: 1, outputBytes: 32, version: 0x13 })
		expect(after.credential.salt).not.toBe(before.credential.salt)
		expect(after.credential.password_hash).not.toBe(before.credential.password_hash)
		expect(
			await services.passwordHasher.verify(PASSWORD, {
				algorithm: after.credential.algorithm,
				parameters: after.credential.parameters,
				salt: after.credential.salt,
				passwordHash: after.credential.password_hash,
			}),
		).toEqual({ valid: true, needsRehash: false })
		const rehashes = await h.repositories.audit.listAuditEvents({ action: 'iam.password.rehash', limit: 10 })
		expect(rehashes.map((event) => event.resource_id)).toEqual([principal])

		// Both pre-existing sessions survive.
		expect(await h.repositories.sessions.getActiveSessionByHash(passwordSession)).not.toBeNull()
		expect(await h.repositories.sessions.getActiveSessionByHash(oidcSession)).not.toBeNull()
	})

	test('a rehash that fails leaves the proven login standing and the legacy verifier in place', async () => {
		const { h, services } = await setup()
		services.repositories.passwords.rehashCredential = () => Promise.reject(new Error('the write failed'))

		const ctx = new TestContext()
		const response = await handleAuth(
			new Request(`${ISSUER}/auth/login`, {
				method: 'POST',
				headers: {
					Origin: ISSUER,
					'Sec-Fetch-Site': 'same-origin',
					'Content-Type': 'application/x-www-form-urlencoded',
					'CF-Connecting-IP': '192.0.2.11',
				},
				body: new URLSearchParams({ email: 'upgrade@example.test', password: PASSWORD }),
			}),
			services,
			AUTH_ENV,
			ctx,
		)
		await ctx.drain()

		expect(response.status).toBe(302)
		expect(response.headers.getSetCookie().some((header) => header.startsWith(`${SESSION_COOKIE}=`))).toBe(true)
		const after = await h.repositories.passwords.lookupLogin('upgrade@example.test')
		if (after.status !== 'found' || after.credential === undefined) throw new Error('expected a stored credential')
		expect(after.credential.algorithm).toBe(PBKDF2_SHA256_ALGORITHM)
	})

	test('a rehash never overwrites a verifier that changed after the login read it', async () => {
		const { h, principal } = await setup()
		const before = await h.repositories.passwords.lookupLogin('upgrade@example.test')
		if (before.status !== 'found' || before.credential === undefined) throw new Error('expected a stored credential')
		const proved = {
			algorithm: before.credential.algorithm,
			parameters: before.credential.parameters,
			salt: before.credential.salt,
			passwordHash: before.credential.password_hash,
		}
		const hasher = new PasswordHashing(BUN_PASSWORD_HASHING)
		// A reset lands between the login's read and its rehash.
		const reset = await hasher.hash('the new password after a reset')
		await h.repositories.passwords.upsertCredential(principal, reset)

		expect(await h.repositories.passwords.rehashCredential(principal, proved, await hasher.hash(PASSWORD))).toBe(false)
		const after = await h.repositories.passwords.lookupLogin('upgrade@example.test')
		if (after.status !== 'found' || after.credential === undefined) throw new Error('expected a stored credential')
		expect(after.credential.password_hash).toBe(reset.passwordHash)
	})
})
