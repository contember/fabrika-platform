/**
 * The shared verifier's own contract: the three states, the TTL, and the bound on unknown-`kid`
 * refetches. Both consumers wrap this class, so a property proven here holds on both sides.
 */

import type { Jwks } from '@fabrika/auth-core'
import { describe, expect, test } from 'bun:test'
import { base64url, exportJWK, exportSPKI, generateKeyPair, importJWK, type JWK, type KeyLike, SignJWT } from 'jose'
import { createJwksCache, TokenVerifier } from '../verifier'
import {
	APP,
	ISSUER,
	KeySource,
	MIXED_JWKS,
	privateKey,
	PUBLIC_JWKS,
	ROTATED_JWKS,
	rotatedPrivateKey,
	RSA_JWK,
	rsaPrivateKey,
	SHORT_RSA_JWK,
	shortRsaPrivateKey,
	signToken,
} from './helpers'

const wallClock = () => Math.floor(Date.now() / 1000)

describe('TokenVerifier', () => {
	test('the key set is fetched once and reused', async () => {
		const keys = new KeySource()
		const verifier = new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: wallClock })
		const token = await signToken({})
		expect((await verifier.verify(token, APP)).ok).toBe(true)
		expect((await verifier.verify(token, APP)).ok).toBe(true)
		expect(keys.calls).toBe(1)
	})

	test('a token for another app, another issuer, or past its expiry is invalid, never unavailable', async () => {
		const keys = new KeySource()
		const verifier = new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: wallClock })
		expect(await verifier.verify(await signToken({ audience: 'another-app' }), APP)).toEqual({ ok: false, reason: 'invalid' })
		expect(await verifier.verify(await signToken({ issuer: 'https://evil.test' }), APP)).toEqual({ ok: false, reason: 'invalid' })
		expect(await verifier.verify(await signToken({ ttlSeconds: -60 }), APP)).toEqual({ ok: false, reason: 'invalid' })
	})

	test('a valid signature with unparseable claims is invalid', async () => {
		const keys = new KeySource()
		const verifier = new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: wallClock })
		// Signed by the PUBLISHED key, so the signature checks out — but `perms` is missing, a shape the
		// token contract forbids. Signature validity alone must not be enough.
		const bogus = await new SignJWT({ iss: ISSUER, aud: APP, sub: 'x', label: null })
			.setProtectedHeader({ alg: 'ES256', kid: 'k1' })
			.setIssuedAt()
			.setExpirationTime('5m')
			.sign(privateKey)
		expect(await verifier.verify(bogus, APP)).toEqual({ ok: false, reason: 'invalid' })
	})

	test('an unknown kid triggers exactly one refetch, then verifies', async () => {
		const keys = new KeySource()
		const verifier = new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: wallClock })
		expect((await verifier.verify(await signToken({}), APP)).ok).toBe(true)
		expect(keys.calls).toBe(1)

		keys.served = ROTATED_JWKS
		expect((await verifier.verify(await signToken({ kid: 'k2', key: rotatedPrivateKey }), APP)).ok).toBe(true)
		expect(keys.calls).toBe(2)
	})

	test('unknown kids cannot be turned into one IAM fetch per request', async () => {
		// Without a cooldown, a caller invents a `kid` and every request becomes a JWKS round trip —
		// defeating the local-verify hot path the whole design rests on.
		const keys = new KeySource()
		const verifier = new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: wallClock })
		for (let i = 0; i < 20; i++) {
			expect((await verifier.verify(await signToken({ kid: `unknown-${i}`, key: rotatedPrivateKey }), APP)).ok).toBe(false)
		}
		expect(keys.calls).toBeLessThanOrEqual(2)
	})

	test('the cooldown lapses, so a real rotation is still picked up', async () => {
		let clock = 1_000_000
		const keys = new KeySource()
		const verifier = new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: () => clock })
		expect((await verifier.verify(await signToken({ kid: 'unknown', key: rotatedPrivateKey }), APP)).ok).toBe(false)
		expect(keys.calls).toBe(2)

		keys.served = ROTATED_JWKS
		clock += 31
		expect((await verifier.verify(await signToken({ kid: 'k2', key: rotatedPrivateKey }), APP)).ok).toBe(true)
		expect(keys.calls).toBe(3)
	})

	test('an unfetchable key set reports `unavailable`, not `invalid`', async () => {
		const keys = new KeySource()
		keys.error = new Error('connect ECONNREFUSED')
		const verifier = new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: wallClock })
		expect(await verifier.verify(await signToken({}), APP)).toEqual({ ok: false, reason: 'unavailable' })
	})

	test('a stale key set is NOT reused once the TTL lapses and the refetch fails', async () => {
		let clock = 1_000_000
		const keys = new KeySource()
		const verifier = new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: () => clock, ttlSeconds: 60 })
		const token = await signToken({ ttlSeconds: 100_000 })
		expect((await verifier.verify(token, APP)).ok).toBe(true)
		clock += 120
		keys.error = new Error('down')
		// The old key set may have been rotated out precisely because it was compromised.
		expect(await verifier.verify(token, APP)).toEqual({ ok: false, reason: 'unavailable' })
	})

	test('a fetch that never settles holds back no other verification over the cache', async () => {
		// In workerd a call started by a request whose context ended never settles; the cache outlives that request.
		const keys = new KeySource()
		const cache = createJwksCache()
		let calls = 0
		const build = () =>
			new TokenVerifier({
				getJwks: () => (++calls === 1 ? new Promise<Jwks>(() => {}) : keys.getJwks()),
				issuer: ISSUER,
				now: wallClock,
				cache,
			})
		const token = await signToken({})
		void build().verify(token, APP)
		expect((await build().verify(token, APP)).ok).toBe(true)
		expect((await build().verify(token, APP)).ok).toBe(true)
		expect(calls).toBe(2)
	})

	test('a fetch that ends after a refetch started later leaves the newer key set in place', async () => {
		const stale = Promise.withResolvers<Jwks>()
		let calls = 0
		const answers = [stale.promise, Promise.resolve(PUBLIC_JWKS), Promise.resolve(ROTATED_JWKS)]
		const verifier = new TokenVerifier({
			getJwks: () => answers[calls++] ?? Promise.reject(new Error('no more answers')),
			issuer: ISSUER,
			now: wallClock,
		})
		const waiting = verifier.verify(await signToken({}), APP)
		const rotated = await signToken({ kid: 'k2', key: rotatedPrivateKey })
		// Its own fetch finds no k2, and the forced refetch stores the rotated set.
		expect((await verifier.verify(rotated, APP)).ok).toBe(true)
		stale.resolve(PUBLIC_JWKS)
		expect((await waiting).ok).toBe(true)
		// Still the rotated set: no fetch, and the cooldown would refuse a forced one.
		expect((await verifier.verify(rotated, APP)).ok).toBe(true)
		expect(calls).toBe(3)
	})

	test('an injected cache is shared, so a second verifier over it starts warm and shares the cooldown', async () => {
		const keys = new KeySource()
		const cache = createJwksCache()
		const build = () => new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: wallClock, cache })

		expect((await build().verify(await signToken({}), APP)).ok).toBe(true)
		expect((await build().verify(await signToken({}), APP)).ok).toBe(true)
		expect(keys.calls).toBe(1)

		for (let i = 0; i < 5; i++) {
			expect((await build().verify(await signToken({ kid: `unknown-${i}`, key: rotatedPrivateKey }), APP)).ok).toBe(false)
		}
		expect(keys.calls).toBe(2)
	})
})

describe('the algorithm follows from the key', () => {
	/** The verdict on `token` against `served`, handed over as a service binding does: unparsed. */
	async function verdict(served: Jwks, token: string): Promise<'valid' | 'invalid' | 'unavailable'> {
		const keys = new KeySource()
		keys.served = served
		const result = await new TokenVerifier({ getJwks: keys.getJwks, issuer: ISSUER, now: wallClock }).verify(token, APP)
		return result.ok ? 'valid' : result.reason
	}

	test('a mixed set verifies a token of either key, and an RSA key alone its own', async () => {
		const rs256 = await signToken({ alg: 'RS256', kid: 'r1', key: rsaPrivateKey })
		expect(await verdict(MIXED_JWKS, await signToken())).toBe('valid')
		expect(await verdict(MIXED_JWKS, rs256)).toBe('valid')
		expect(await verdict({ keys: [RSA_JWK] }, rs256)).toBe('valid')
		expect(await verdict(PUBLIC_JWKS, rs256)).toBe('invalid')
	})

	test('a header that names the other key or the other algorithm is refused', async () => {
		expect(await verdict(MIXED_JWKS, await signToken({ alg: 'RS256', kid: 'k1', key: rsaPrivateKey }))).toBe('invalid')
		expect(await verdict(MIXED_JWKS, await signToken({ alg: 'ES256', kid: 'r1' }))).toBe('invalid')
	})

	test('an algorithm outside the list is refused though the key could verify it', async () => {
		const { alg: _, ...bare } = RSA_JWK
		const jwk = await exportJWK((await generateKeyPair('RS256', { extractable: true, modulusLength: 3072 })).privateKey)
		for (const alg of ['PS256', 'RS384', 'RS512']) {
			const token = await signToken({ alg, kid: 'x', key: await importKey(jwk, alg) })
			expect(await verdict({ keys: [{ ...bare, n: jwk.n, e: jwk.e, kid: 'x' }] }, token)).toBe('invalid')
		}
		const p384 = await generateKeyPair('ES384')
		expect(await verdict(PUBLIC_JWKS, await signToken({ alg: 'ES384', key: p384.privateKey }))).toBe('invalid')
	})

	test('an HMAC over the published RSA key, and a token without a signature, are refused', async () => {
		const spki = await exportSPKI(await importKey({ ...RSA_JWK, ext: true }, 'RS256'))
		for (const secret of [spki, RSA_JWK.n ?? '', JSON.stringify(RSA_JWK)]) {
			expect(await verdict(MIXED_JWKS, await signToken({ alg: 'HS256', kid: 'r1', key: new TextEncoder().encode(secret) }))).toBe('invalid')
		}
		const [, payload] = (await signToken()).split('.')
		for (const kid of ['k1', 'r1']) {
			expect(await verdict(MIXED_JWKS, `${base64url.encode(JSON.stringify({ alg: 'none', kid }))}.${payload}.`)).toBe('invalid')
		}
	})

	test('an RSA key under 3072 bits verifies nothing, and a set of such keys alone is an outage', async () => {
		const token = await signToken({ alg: 'RS256', kid: 'short', key: shortRsaPrivateKey })
		expect(await verdict({ keys: [...PUBLIC_JWKS.keys, SHORT_RSA_JWK] }, token)).toBe('invalid')
		expect(await verdict({ keys: [...PUBLIC_JWKS.keys, SHORT_RSA_JWK] }, await signToken())).toBe('valid')
		expect(await verdict({ keys: [SHORT_RSA_JWK] }, token)).toBe('unavailable')
	})
})

async function importKey(jwk: JWK, alg: string): Promise<KeyLike> {
	const key = await importJWK(jwk, alg)
	if (key instanceof Uint8Array) throw new Error('not an asymmetric key')
	return key
}
