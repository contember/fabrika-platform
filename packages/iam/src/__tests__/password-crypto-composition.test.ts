/**
 * What each composition root builds for passwords. Both hash with Argon2id at OWASP's cost through the same WebAssembly
 * module, loaded the way their runtime allows, and both accept the same lowest minimum length. They differ only in the
 * legacy PBKDF2 verifiers they can check: production Cloudflare Workers refuse PBKDF2 above 100,000 iterations with
 * `NotSupportedError`, which workerd, miniflare and Bun do not, so only an assertion on what the Worker root builds can
 * keep it from deriving more.
 */

import { PASSWORD_MIN_LENGTH_FLOOR } from '@fabrika/iam-contract'
import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { RequestContext } from '../env'
import { createRuntime } from '../node/runtime'
import { ARGON2ID_ALGORITHM, PBKDF2_SHA256_ALGORITHM } from '../password-crypto'
import { buildServices, type Services } from '../services'

mock.module('cloudflare:workers', () => ({
	WorkerEntrypoint: class<E> {
		constructor(public readonly ctx: RequestContext, public readonly env: E) {}
	},
	DurableObject: class<E> {
		constructor(public readonly ctx: unknown, public readonly env: E) {}
	},
}))
// What wrangler's default `CompiledWasm` rule makes of the Worker's `.wasm` import, and lopata's too: a compiled module.
// Bun on its own loads a `.wasm` import as an asset.
mock.module('@phi-ag/argon2/argon2.wasm', () => ({
	default: new WebAssembly.Module(readFileSync(fileURLToPath(import.meta.resolve('@phi-ag/argon2/argon2.wasm')))),
}))

const { iamEnv } = await import('../index')

const WORKERS_PBKDF2_ITERATION_CAP = 100_000
const PASSWORD = 'a perfectly reasonable long password'
const OWASP_ARGON2ID = { memoryKiB: 19_456, iterations: 2, parallelism: 1, outputBytes: 32, version: 0x13 }

/** `iamEnv` only hands the binding to the repositories, which this suite never queries. */
class UnusedD1 implements D1Database {
	prepare(): D1PreparedStatement {
		throw new Error('the composition test never queries D1')
	}
	batch<T = unknown>(): Promise<D1Result<T>[]> {
		throw new Error('the composition test never queries D1')
	}
	exec(): Promise<D1ExecResult> {
		throw new Error('the composition test never queries D1')
	}
	dump(): Promise<ArrayBuffer> {
		throw new Error('the composition test never queries D1')
	}
	withSession(): D1DatabaseSession {
		throw new Error('the composition test never queries D1')
	}
}

function workerServices(): Services {
	return buildServices(iamEnv({
		DB: new UnusedD1(),
		HUMAN_EMAIL_DOMAINS: '[]',
		HUMAN_EMAILS: '[]',
		IAM_BOOTSTRAP_ADMINS: '[]',
		ENVIRONMENT: 'local',
		ISSUER: 'http://localhost:18191',
		OIDC_ENABLED: 'false',
		PASSWORD_ENABLED: 'true',
	}))
}

async function withBunServices<T>(run: (services: Services) => Promise<T>): Promise<T> {
	const runtime = await createRuntime({
		ENVIRONMENT: 'local',
		ISSUER: 'http://localhost:18191',
		FABRIKA_IAM_DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:1/iam',
		FABRIKA_IAM_OIDC_ENABLED: 'false',
		FABRIKA_IAM_PASSWORD_ENABLED: 'true',
	})
	try {
		return await run(buildServices(runtime.env))
	} finally {
		await runtime.shutdown()
	}
}

async function pbkdf2Verifier(iterations: number) {
	const salt = crypto.getRandomValues(new Uint8Array(16))
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(PASSWORD), 'PBKDF2', false, ['deriveBits'])
	const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256))
	const hex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
	return { algorithm: PBKDF2_SHA256_ALGORITHM, parameters: JSON.stringify({ iterations, outputBytes: 32 }), salt: hex(salt), passwordHash: hex(bits) }
}

afterEach(() => {
	mock.restore()
})

describe('the password hashing each composition root builds', () => {
	test("the Worker hashes with Argon2id at OWASP's cost, and the Bun process verifies what it wrote", async () => {
		const stored = await workerServices().passwordHasher.hash(PASSWORD)

		expect(stored.algorithm).toBe(ARGON2ID_ALGORITHM)
		expect(JSON.parse(stored.parameters)).toEqual(OWASP_ARGON2ID)
		expect(await workerServices().passwordHasher.verify(PASSWORD, stored)).toEqual({ valid: true, needsRehash: false })
		expect(await withBunServices((services) => services.passwordHasher.verify(PASSWORD, stored))).toEqual({ valid: true, needsRehash: false })
	})

	test('the Bun process hashes with the same Argon2id cost, and the Worker verifies what it wrote', async () => {
		const stored = await withBunServices((services) => services.passwordHasher.hash(PASSWORD))

		expect(stored.algorithm).toBe(ARGON2ID_ALGORITHM)
		expect(JSON.parse(stored.parameters)).toEqual(OWASP_ARGON2ID)
		expect(await workerServices().passwordHasher.verify(PASSWORD, stored)).toEqual({ valid: true, needsRehash: false })
	})

	test('both accept the same lowest minimum length', async () => {
		expect(workerServices().config.authentication.password.minLengthFloor).toBe(PASSWORD_MIN_LENGTH_FLOOR)
		expect(await withBunServices((services) => Promise.resolve(services.config.authentication.password.minLengthFloor))).toBe(
			PASSWORD_MIN_LENGTH_FLOOR,
		)
	})

	test('the Worker refuses a legacy PBKDF2 verifier above its cap without deriving PBKDF2 at all', async () => {
		const stored = await pbkdf2Verifier(600_000)
		const deriveBits = spyOn(crypto.subtle, 'deriveBits')

		expect(await workerServices().passwordHasher.verify(PASSWORD, stored)).toEqual({ valid: false, needsRehash: false })
		expect(deriveBits).not.toHaveBeenCalled()
	})

	test('the Worker verifies a legacy PBKDF2 verifier within its cap and asks for the Argon2id rehash', async () => {
		const stored = await pbkdf2Verifier(WORKERS_PBKDF2_ITERATION_CAP)

		expect(await workerServices().passwordHasher.verify(PASSWORD, stored)).toEqual({ valid: true, needsRehash: true })
	})

	test('the Bun process verifies a legacy verifier at 600,000 iterations and asks for the rehash', async () => {
		const stored = await pbkdf2Verifier(600_000)

		expect(await withBunServices((services) => services.passwordHasher.verify(PASSWORD, stored))).toEqual({ valid: true, needsRehash: true })
	})
})
