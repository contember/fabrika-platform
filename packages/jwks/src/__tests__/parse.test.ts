import { describe, expect, test } from 'bun:test'
import { parseJwks } from '../index'
import { TokenVerifier } from '../verifier'
import { APP, ISSUER, MIXED_JWKS, PUBLIC_JWKS, RSA_JWK, SHORT_RSA_JWK, signToken } from './helpers'

/** An ML-DSA public key as `draft-ietf-cose-dilithium` publishes it: `kty` `AKP`, no `crv`, `x` or `y`. */
const ML_DSA_KEY = { kty: 'AKP', alg: 'ML-DSA-44', pub: 'cHVibGlj', kid: 'pq-1', use: 'sig' }

describe('parseJwks', () => {
	test('requires own keys and kty, ignores inherited optional fields, and rejects own undefined', () => {
		expect(parseJwks(Object.create({ keys: [{ kty: 'EC' }] }))).toBeNull()
		expect(parseJwks({ keys: [Object.create({ kty: 'EC' })] })).toBeNull()
		const key: object = Object.create({ kid: 'inherited', x: 42 })
		Object.defineProperty(key, 'kty', { value: 'EC' })
		expect(parseJwks({ keys: [key] })).toStrictEqual({ keys: [{ kty: 'EC' }] })
		Object.defineProperty(key, 'kid', { value: undefined })
		expect(parseJwks({ keys: [key] })).toBeNull()
	})

	test('preserves EC values, key order and optional property presence while dropping extra fields', () => {
		const keys = [
			...PUBLIC_JWKS.keys,
			{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
			{ kty: 'EC', kid: '', alg: '', use: '' },
			{ kty: 'EC' },
		]
		expect(parseJwks({ keys: keys.map(key => ({ ...key, extra: true, d: 'private' })), extra: true })).toStrictEqual({ keys })
	})

	test('skips a key of another kty and keeps the EC keys in order', () => {
		const foreign = [ML_DSA_KEY, { kty: 'RSA', n: 'modulus', e: 'AQAB' }, { kty: 'OKP', crv: 'Ed25519', x: 'x' }, { kty: 'oct', k: 'secret' }]
		expect(parseJwks({ keys: [foreign[0], ...PUBLIC_JWKS.keys, ...foreign.slice(1)] })).toStrictEqual(PUBLIC_JWKS)
		expect(parseJwks({ keys: foreign })).toBeNull()
	})

	test('keeps an RSA key beside the EC keys or alone, its public members only', () => {
		expect(parseJwks({ keys: MIXED_JWKS.keys.map(key => ({ ...key, d: 'private', p: 'private' })) })).toStrictEqual(MIXED_JWKS)
		expect(parseJwks({ keys: [RSA_JWK] })).toStrictEqual({ keys: [RSA_JWK] })
	})

	test('skips an RSA key no token may be signed with, and refuses a set of nothing else', () => {
		const unusable = [SHORT_RSA_JWK, { ...RSA_JWK, e: 'Aw' }, { ...RSA_JWK, alg: 'PS256' }, { kty: 'RSA' }]
		expect(parseJwks({ keys: [...unusable, ...PUBLIC_JWKS.keys] })).toStrictEqual(PUBLIC_JWKS)
		for (const key of unusable) expect(parseJwks({ keys: [key] })).toBeNull()
	})

	test('a token signed with a published EC key verifies while the set also carries an ML-DSA key', async () => {
		const served = { keys: [ML_DSA_KEY, ...PUBLIC_JWKS.keys] }
		const verifier = new TokenVerifier({
			getJwks: () => {
				const jwks = parseJwks(served)
				return jwks === null ? Promise.reject(new Error('no usable key set')) : Promise.resolve(jwks)
			},
			issuer: ISSUER,
			now: () => Math.floor(Date.now() / 1000),
		})
		expect((await verifier.verify(await signToken({}), APP)).ok).toBe(true)
		expect(await verifier.verify(await signToken({ kid: 'pq-1' }), APP)).toEqual({ ok: false, reason: 'invalid' })
	})

	test('an empty set remains empty', () => {
		expect(parseJwks({ keys: [] })).toStrictEqual({ keys: [] })
	})

	const malformed: [string, unknown][] = [
		['null', null],
		['a primitive', 'keys'],
		['an array', []],
		['missing keys', {}],
		['keys is not an array', { keys: {} }],
		['a null member', { keys: [null] }],
		['a primitive member', { keys: ['EC'] }],
		['an array member', { keys: [[]] }],
		['missing kty', { keys: [{ crv: 'P-256' }] }],
		['non-string kty', { keys: [{ kty: 42 }] }],
		['an EC key beside a key of another kty', { keys: [{ kty: 'EC', kid: 42 }, ML_DSA_KEY] }],
		['a key of another kty without an own kty', { keys: [...PUBLIC_JWKS.keys, Object.create(ML_DSA_KEY)] }],
	]
	for (const [name, body] of malformed) {
		test(`rejects ${name}`, () => {
			expect(parseJwks(body)).toBeNull()
		})
	}

	for (const field of ['crv', 'x', 'y', 'kid', 'alg', 'use']) {
		test(`rejects a present non-string ${field} rather than dropping it`, () => {
			for (const value of [null, 42, false, {}, [], undefined]) {
				expect(parseJwks({ keys: [...PUBLIC_JWKS.keys, { kty: 'EC', [field]: value }] })).toBeNull()
			}
		})
	}

	for (const field of ['n', 'e', 'kid', 'alg', 'use']) {
		test(`rejects a present non-string ${field} of an RSA key`, () => {
			for (const value of [null, 42, {}, undefined]) {
				expect(parseJwks({ keys: [...PUBLIC_JWKS.keys, { ...RSA_JWK, [field]: value }] })).toBeNull()
			}
		})
	}
})
