import Argon2, { Argon2Type, Argon2Version } from '@phi-ag/argon2'
import { z } from 'zod'

/** What `hash` derives every new verifier with (ADR-0020, "Password verifiers"). */
export const ARGON2ID_ALGORITHM = 'argon2id'
/** OWASP's Argon2id configuration of 19 MiB, two passes and one lane, with a 32-byte tag and Argon2 version 1.3. */
export const ARGON2ID_MEMORY_KIB = 19_456
export const ARGON2ID_ITERATIONS = 2
export const ARGON2ID_PARALLELISM = 1
export const ARGON2ID_OUTPUT_BYTES = 32
export const ARGON2ID_VERSION = 0x13
export const PASSWORD_SALT_BYTES = 16

/** The verifiers IAM wrote before Argon2id. They still verify, and a login that proves one replaces it. */
export const PBKDF2_SHA256_ALGORITHM = 'pbkdf2-sha256'
/** Production Cloudflare Workers refuse PBKDF2 above this with `NotSupportedError`; workerd, miniflare and Bun do not. */
export const PBKDF2_SHA256_WORKERS_MAX_ITERATIONS = 100_000
/** The most PBKDF2 iterations a stored verifier may name; the Bun process derives up to it. */
export const PBKDF2_SHA256_MAX_STORED_ITERATIONS = 10_000_000

export interface StoredPasswordHash {
	algorithm: string
	parameters: string
	salt: string
	passwordHash: string
}

export interface PasswordVerification {
	valid: boolean
	needsRehash: boolean
}

export interface PasswordHasher {
	hash(password: string): Promise<StoredPasswordHash>
	verify(password: string, stored: StoredPasswordHash): Promise<PasswordVerification>
}

export interface Argon2idParameters {
	memoryKiB: number
	iterations: number
	parallelism: number
	outputBytes: number
	version: number
}

/** Derives Argon2id tags. Each runtime has one, which its composition root builds over the WebAssembly module. */
export interface Argon2idEngine {
	derive(password: string, salt: Uint8Array, parameters: Argon2idParameters): Promise<Uint8Array>
}

/**
 * What a composition root supplies for its runtime: a port, not a variable. Both roots must pass it, so a new
 * composition cannot fall back to another runtime's limits.
 */
export interface PasswordHashingRuntime {
	readonly argon2id: Argon2idEngine
	/** The most PBKDF2 iterations this runtime's WebCrypto derives. A legacy verifier above it cannot be checked here. */
	readonly pbkdf2MaxIterations: number
}

const CURRENT: Argon2idParameters = {
	memoryKiB: ARGON2ID_MEMORY_KIB,
	iterations: ARGON2ID_ITERATIONS,
	parallelism: ARGON2ID_PARALLELISM,
	outputBytes: ARGON2ID_OUTPUT_BYTES,
	version: ARGON2ID_VERSION,
}

/**
 * The Argon2id engine over one WebAssembly instance, made on the first derivation and kept for the isolate or process.
 * A derivation runs synchronously to its end, so the instance never serves two at once and its memory grows once to
 * the largest cost it derived (19 MiB at the current one), however many logins arrive together.
 */
export function wasmArgon2idEngine(instantiate: () => WebAssembly.Instance): Argon2idEngine {
	let argon2: Argon2 | undefined
	return {
		derive(password, salt, parameters) {
			argon2 ??= new Argon2(instantiate())
			const { hash } = argon2.hash(password, {
				salt,
				hashLength: parameters.outputBytes,
				timeCost: parameters.iterations,
				memoryCost: parameters.memoryKiB,
				parallelism: parameters.parallelism,
				type: Argon2Type.Argon2id,
				version: Argon2Version.Version13,
			})
			return Promise.resolve(hash)
		},
	}
}

function encodeHex(bytes: Uint8Array): string {
	let value = ''
	for (const byte of bytes) {
		value += byte.toString(16).padStart(2, '0')
	}
	return value
}

function decodeHex(value: string): Uint8Array<ArrayBuffer> | null {
	if (value.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(value)) {
		return null
	}
	const bytes = new Uint8Array(value.length / 2)
	for (let index = 0; index < bytes.length; index += 1) {
		const byte = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
		if (!Number.isFinite(byte)) {
			return null
		}
		bytes[index] = byte
	}
	return bytes
}

/**
 * What a stored Argon2id verifier may ask for. The memory bound keeps a hand-edited or foreign row from asking a Worker
 * isolate (128 MB) for more than it has; nothing IAM writes comes near it.
 */
const argon2idParametersSchema = z.object({
	memoryKiB: z.number().int().min(8).max(65_536),
	iterations: z.number().int().min(1).max(16),
	parallelism: z.number().int().min(1).max(8),
	outputBytes: z.number().int().min(16).max(64),
	version: z.literal(ARGON2ID_VERSION),
}).refine((parameters) => parameters.memoryKiB >= 8 * parameters.parallelism)

const pbkdf2ParametersSchema = z.object({
	iterations: z.number().int().positive().max(PBKDF2_SHA256_MAX_STORED_ITERATIONS),
	outputBytes: z.number().int().positive().max(128),
})

function parseJson(value: string): unknown {
	try {
		return JSON.parse(value)
	} catch {
		return null
	}
}

async function derivePbkdf2(
	password: string,
	salt: Uint8Array<ArrayBuffer>,
	parameters: z.infer<typeof pbkdf2ParametersSchema>,
): Promise<Uint8Array<ArrayBuffer>> {
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
	const bits = await crypto.subtle.deriveBits(
		{ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: parameters.iterations },
		key,
		parameters.outputBytes * 8,
	)
	return new Uint8Array(bits)
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
	let difference = left.length ^ right.length
	const length = Math.max(left.length, right.length)
	for (let index = 0; index < length; index += 1) {
		difference |= (left[index] ?? 0) ^ (right[index] ?? 0)
	}
	return difference === 0
}

const REFUSED: PasswordVerification = { valid: false, needsRehash: false }

/**
 * Hashes with Argon2id and verifies Argon2id and legacy PBKDF2-SHA256 verifiers. A valid verifier of another algorithm,
 * cost or salt length answers `needsRehash`, and the login replaces it with one `hash` derived.
 */
export class PasswordHashing implements PasswordHasher {
	constructor(private readonly runtime: PasswordHashingRuntime) {}

	async hash(password: string): Promise<StoredPasswordHash> {
		const salt = crypto.getRandomValues(new Uint8Array(PASSWORD_SALT_BYTES))
		const passwordHash = await this.runtime.argon2id.derive(password, salt, CURRENT)
		return {
			algorithm: ARGON2ID_ALGORITHM,
			parameters: JSON.stringify(CURRENT),
			salt: encodeHex(salt),
			passwordHash: encodeHex(passwordHash),
		}
	}

	async verify(password: string, stored: StoredPasswordHash): Promise<PasswordVerification> {
		const salt = decodeHex(stored.salt)
		const expected = decodeHex(stored.passwordHash)
		if (salt === null || expected === null) {
			return REFUSED
		}
		if (stored.algorithm === ARGON2ID_ALGORITHM) {
			const parameters = argon2idParametersSchema.safeParse(parseJson(stored.parameters))
			// The engine refuses a salt under 8 bytes; IAM never wrote one.
			if (!parameters.success || salt.length < 8) {
				return REFUSED
			}
			const valid = constantTimeEqual(await this.runtime.argon2id.derive(password, salt, parameters.data), expected)
			const needsRehash = valid && (!sameArgon2idCost(parameters.data) || salt.length !== PASSWORD_SALT_BYTES)
			return { valid, needsRehash }
		}
		if (stored.algorithm === PBKDF2_SHA256_ALGORITHM) {
			const parameters = pbkdf2ParametersSchema.safeParse(parseJson(stored.parameters))
			if (!parameters.success) {
				return REFUSED
			}
			if (parameters.data.iterations > this.runtime.pbkdf2MaxIterations) {
				// Spend the current cost anyway, so a verifier this runtime cannot check answers no faster than a wrong password.
				// A fresh salt: the stored one is PBKDF2's and may be shorter than Argon2id takes.
				await this.runtime.argon2id.derive(password, crypto.getRandomValues(new Uint8Array(PASSWORD_SALT_BYTES)), CURRENT)
				return REFUSED
			}
			const valid = constantTimeEqual(await derivePbkdf2(password, salt, parameters.data), expected)
			return { valid, needsRehash: valid }
		}
		return REFUSED
	}
}

function sameArgon2idCost(parameters: Argon2idParameters): boolean {
	return parameters.memoryKiB === CURRENT.memoryKiB
		&& parameters.iterations === CURRENT.iterations
		&& parameters.parallelism === CURRENT.parallelism
		&& parameters.outputBytes === CURRENT.outputBytes
}
