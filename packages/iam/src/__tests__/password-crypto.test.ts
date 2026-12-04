import { describe, expect, test } from 'bun:test'
import { BUN_PASSWORD_HASHING } from '../node/password-hashing'
import {
	ARGON2ID_ALGORITHM,
	ARGON2ID_ITERATIONS,
	ARGON2ID_MEMORY_KIB,
	ARGON2ID_OUTPUT_BYTES,
	ARGON2ID_PARALLELISM,
	ARGON2ID_VERSION,
	type Argon2idParameters,
	PASSWORD_SALT_BYTES,
	PasswordHashing,
	type PasswordHashingRuntime,
	PBKDF2_SHA256_ALGORITHM,
} from '../password-crypto'

/** The Bun runtime, counting the Argon2id derivations it runs. */
function counting(
	pbkdf2MaxIterations = BUN_PASSWORD_HASHING.pbkdf2MaxIterations,
): { runtime: PasswordHashingRuntime; derived: Argon2idParameters[] } {
	const derived: Argon2idParameters[] = []
	return {
		derived,
		runtime: {
			pbkdf2MaxIterations,
			argon2id: {
				derive(password, salt, parameters) {
					derived.push(parameters)
					return BUN_PASSWORD_HASHING.argon2id.derive(password, salt, parameters)
				},
			},
		},
	}
}

const hex = (value: string): string => [...new TextEncoder().encode(value)].map((byte) => byte.toString(16).padStart(2, '0')).join('')

describe('Argon2id', () => {
	test("verifies the reference implementation's Argon2id vector, and asks to rehash it at the current cost", async () => {
		// phc-winner-argon2 `src/test.c`: Argon2id v1.3, t = 2, m = 2^16 KiB, p = 1, "password", "somesalt".
		const stored = {
			algorithm: ARGON2ID_ALGORITHM,
			parameters: JSON.stringify({ memoryKiB: 65_536, iterations: 2, parallelism: 1, outputBytes: 32, version: 0x13 }),
			salt: hex('somesalt'),
			passwordHash: '09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7',
		}
		const hasher = new PasswordHashing(BUN_PASSWORD_HASHING)

		expect(await hasher.verify('password', stored)).toEqual({ valid: true, needsRehash: true })
		expect(await hasher.verify('passwore', stored)).toEqual({ valid: false, needsRehash: false })
	})

	test("hashes with OWASP's 19 MiB, two passes and one lane, and verifies without storing the password", async () => {
		const hasher = new PasswordHashing(BUN_PASSWORD_HASHING)
		const stored = await hasher.hash('correct horse battery staple')

		expect(stored.algorithm).toBe(ARGON2ID_ALGORITHM)
		expect(JSON.parse(stored.parameters)).toEqual({ memoryKiB: 19_456, iterations: 2, parallelism: 1, outputBytes: 32, version: 0x13 })
		expect([ARGON2ID_MEMORY_KIB, ARGON2ID_ITERATIONS, ARGON2ID_PARALLELISM, ARGON2ID_OUTPUT_BYTES, ARGON2ID_VERSION]).toEqual([19_456, 2, 1, 32, 0x13])
		expect(stored.salt).toHaveLength(PASSWORD_SALT_BYTES * 2)
		expect(stored.passwordHash).toHaveLength(ARGON2ID_OUTPUT_BYTES * 2)
		expect(stored.passwordHash).not.toContain(hex('correct'))
		expect(await hasher.verify('correct horse battery staple', stored)).toEqual({ valid: true, needsRehash: false })
		expect(await hasher.verify('wrong', stored)).toEqual({ valid: false, needsRehash: false })
		expect((await hasher.hash('correct horse battery staple')).salt).not.toBe(stored.salt)
	})

	test('a verifier of another cost or a short salt verifies and asks for a rehash; a wrong password asks for nothing', async () => {
		const hasher = new PasswordHashing(BUN_PASSWORD_HASHING)
		const salt = new Uint8Array(8).fill(7)
		const parameters = { memoryKiB: 1_024, iterations: 1, parallelism: 1, outputBytes: 32, version: 0x13 }
		const tag = await BUN_PASSWORD_HASHING.argon2id.derive('password', salt, parameters)
		const stored = {
			algorithm: ARGON2ID_ALGORITHM,
			parameters: JSON.stringify(parameters),
			salt: [...salt].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
			passwordHash: [...tag].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
		}

		expect(await hasher.verify('password', stored)).toEqual({ valid: true, needsRehash: true })
		expect(await hasher.verify('not the password', stored)).toEqual({ valid: false, needsRehash: false })
	})

	test.each([
		'null',
		'{',
		'{}',
		'{"memoryKiB":19456,"iterations":2,"parallelism":1,"outputBytes":32}',
		'{"memoryKiB":19456,"iterations":2,"parallelism":1,"outputBytes":32,"version":16}',
		'{"memoryKiB":65537,"iterations":2,"parallelism":1,"outputBytes":32,"version":19}',
		'{"memoryKiB":7,"iterations":2,"parallelism":1,"outputBytes":32,"version":19}',
		'{"memoryKiB":16,"iterations":2,"parallelism":4,"outputBytes":32,"version":19}',
		'{"memoryKiB":19456,"iterations":0,"parallelism":1,"outputBytes":32,"version":19}',
		'{"memoryKiB":19456,"iterations":17,"parallelism":1,"outputBytes":32,"version":19}',
		'{"memoryKiB":19456,"iterations":2,"parallelism":9,"outputBytes":32,"version":19}',
		'{"memoryKiB":19456,"iterations":2,"parallelism":1,"outputBytes":15,"version":19}',
		'{"memoryKiB":19456.5,"iterations":2,"parallelism":1,"outputBytes":32,"version":19}',
	])('fails closed on stored parameters it does not take, without deriving: %s', async (parameters) => {
		const { runtime, derived } = counting()
		expect(
			await new PasswordHashing(runtime).verify('password', {
				algorithm: ARGON2ID_ALGORITHM,
				parameters,
				salt: hex('somesalt'),
				passwordHash: '00'.repeat(32),
			}),
		).toEqual({ valid: false, needsRehash: false })
		expect(derived).toEqual([])
	})
})

describe('legacy PBKDF2-SHA256', () => {
	test('a valid verifier, extended parameters included, verifies and always asks for a rehash', async () => {
		const hasher = new PasswordHashing(BUN_PASSWORD_HASHING)
		expect(
			await hasher.verify('password', {
				algorithm: PBKDF2_SHA256_ALGORITHM,
				parameters: '{"iterations":1,"outputBytes":32,"extension":true}',
				salt: '73616c74',
				passwordHash: '120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b',
			}),
		).toEqual({ valid: true, needsRehash: true })
		expect(
			await hasher.verify('passwore', {
				algorithm: PBKDF2_SHA256_ALGORITHM,
				parameters: '{"iterations":1,"outputBytes":32}',
				salt: '73616c74',
				passwordHash: '120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b',
			}),
		).toEqual({ valid: false, needsRehash: false })
	})

	test.each([
		'null',
		'[]',
		'{',
		'{"iterations":"1","outputBytes":32}',
		'{"iterations":0,"outputBytes":32}',
		'{"iterations":1.5,"outputBytes":32}',
		'{"iterations":10000001,"outputBytes":32}',
		'{"iterations":1,"outputBytes":0}',
		'{"iterations":1,"outputBytes":129}',
		'{"iterations":1,"outputBytes":1.5}',
	])('fails closed on malformed persisted parameters %s', async (parameters) => {
		expect(
			await new PasswordHashing(BUN_PASSWORD_HASHING).verify('password', {
				algorithm: PBKDF2_SHA256_ALGORITHM,
				parameters,
				salt: '73616c74',
				passwordHash: '',
			}),
		).toEqual({ valid: false, needsRehash: false })
	})

	test("a count above the runtime's PBKDF2 limit is refused, after spending the current Argon2id cost once", async () => {
		const { runtime, derived } = counting(100_000)
		const verification = await new PasswordHashing(runtime).verify('password', {
			algorithm: PBKDF2_SHA256_ALGORITHM,
			parameters: '{"iterations":600000,"outputBytes":32}',
			salt: '73616c74',
			passwordHash: '00'.repeat(32),
		})

		expect(verification).toEqual({ valid: false, needsRehash: false })
		expect(derived).toEqual([{ memoryKiB: 19_456, iterations: 2, parallelism: 1, outputBytes: 32, version: 0x13 }])
	})
})

test('an unknown algorithm or a malformed encoding is refused', async () => {
	const hasher = new PasswordHashing(BUN_PASSWORD_HASHING)
	const stored = await hasher.hash('password')

	expect(await hasher.verify('password', { ...stored, algorithm: 'unknown' })).toEqual({ valid: false, needsRehash: false })
	expect(await hasher.verify('password', { ...stored, salt: 'not-hex' })).toEqual({ valid: false, needsRehash: false })
	expect(await hasher.verify('password', { ...stored, passwordHash: 'zz' })).toEqual({ valid: false, needsRehash: false })
	expect(await hasher.verify('password', { ...stored, parameters: '{}' })).toEqual({ valid: false, needsRehash: false })
})
