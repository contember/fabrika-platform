// The rehash of a password verifier on both engines: a compare-and-swap on the verifier the login read, recorded only
// when it replaced it. On Postgres the write and its audit row go through the guarded CTE form of `AuditWriter`, which
// the SQLite login tests do not reach. Postgres runs when FABRIKA_TEST_POSTGRES_URL is set and skips cleanly otherwise.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type AuditEventInput, createPostgresIamRepositories, type IamRepositories } from '../db'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import { PasswordHashing, PBKDF2_SHA256_ALGORITHM, type StoredPasswordHash } from '../password-crypto'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`password-rehash-repository.test.ts ${skipReason}`)
}

let postgres: PostgresFixture | null = null

beforeAll(async () => {
	if (hasPostgres) postgres = await createPostgres('iam_password_rehash')
})

afterAll(async () => {
	await postgres?.close()
})

const hasher = new PasswordHashing(BUN_PASSWORD_HASHING)
let seq = 0

function event(principalId: string): AuditEventInput {
	return {
		requestId: 'request-rehash',
		principalId,
		principalLabel: principalId,
		app: 'propustka',
		action: 'iam.password.rehash',
		resourceType: 'principal',
		resourceId: principalId,
	}
}

/** A stand-in for a PBKDF2 verifier an older release wrote; the repository compares it, it never derives it. */
function legacy(marker: string): StoredPasswordHash {
	return {
		algorithm: PBKDF2_SHA256_ALGORITHM,
		parameters: JSON.stringify({ iterations: 1_000, outputBytes: 32 }),
		salt: '00112233445566778899aabbccddeeff',
		passwordHash: marker.padEnd(64, '0'),
	}
}

async function rehashes(repositories: IamRepositories, principalId: string): Promise<number> {
	const events = await repositories.audit.listAuditEvents({ principalId, action: 'iam.password.rehash', limit: 10 })
	return events.length
}

async function storedHash(repositories: IamRepositories, email: string): Promise<string | undefined> {
	const lookup = await repositories.passwords.lookupLogin(email)
	return lookup.status === 'found' ? lookup.credential?.password_hash : undefined
}

const engines: { name: string; repositories: () => IamRepositories; skip: boolean }[] = [
	{ name: 'SQLite', repositories: () => createHarness().repositories, skip: false },
	{
		name: 'Postgres',
		repositories: () => {
			if (postgres === null) throw new Error('postgres')
			return createPostgresIamRepositories(postgres.db)
		},
		skip: !hasPostgres,
	},
]

for (const engine of engines) {
	describe.skipIf(engine.skip)(`password rehash (${engine.name})`, () => {
		test('replaces the verifier the login read and records it once', async () => {
			const repositories = engine.repositories()
			seq += 1
			const email = `rehash-${seq}@example.com`
			const { id } = await repositories.principals.createUser(`rehash-sub-${seq}`, email)
			const proved = legacy('aa')
			await repositories.passwords.upsertCredential(id, proved)
			const next = await hasher.hash('a perfectly reasonable long password')

			expect(await repositories.passwords.rehashCredential(id, proved, next, event(id))).toBe(true)
			expect(await storedHash(repositories, email)).toBe(next.passwordHash)
			expect(await rehashes(repositories, id)).toBe(1)

			// The same swap again finds the new verifier, so it changes nothing and records nothing.
			expect(await repositories.passwords.rehashCredential(id, proved, await hasher.hash('another'), event(id))).toBe(false)
			expect(await storedHash(repositories, email)).toBe(next.passwordHash)
			expect(await rehashes(repositories, id)).toBe(1)
		})

		test('loses to a verifier written after the login read, without an audit row', async () => {
			const repositories = engine.repositories()
			seq += 1
			const email = `rehash-${seq}@example.com`
			const { id } = await repositories.principals.createUser(`rehash-sub-${seq}`, email)
			const proved = legacy('bb')
			await repositories.passwords.upsertCredential(id, proved)
			const reset = await hasher.hash('the new password after a reset')
			await repositories.passwords.upsertCredential(id, reset)

			expect(await repositories.passwords.rehashCredential(id, proved, await hasher.hash('the old password'), event(id))).toBe(false)
			expect(await storedHash(repositories, email)).toBe(reset.passwordHash)
			expect(await rehashes(repositories, id)).toBe(0)
		})
	})
}
