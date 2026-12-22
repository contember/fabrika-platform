// A relay's external token issuers (ADR-0100 "Issuers"): `ctx.verify.<name>` refuses every fault of a token by its
// reason and never throws for one, accepts a token only for the exact audience, and keeps each issuer's key set by the
// rules of its cache: a refetch for an unknown key at most once a minute, a failed or keyless refresh never replacing a
// good set, a stale set for at most a day past its age (none for an issuer that refuses stale keys), no redirect, no
// oversized answer. Then the same behind the test kit's proxy, where `jwksFetch` stands in for the network, and on
// Bun's own `fetch`, outside the relay's egress.

import { compileContract } from '@fabrika/app/contract'
import { boot, serve } from '@fabrika/app/implement'
import { type TestKit, testKit } from '@fabrika/app/testing'
import { type ContractArtifact, contractDigest, encodedArtifactJson, FABRIKA_CONTRACT_DIGEST, type RelayIssuerArtifact } from '@fabrika/auth-core'
import { scoped } from '@fabrika/db'
import { testDatabase } from '@fabrika/db/testing-sqlite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { base64url, CompactSign, exportJWK, generateKeyPair, importJWK, type JWK, type KeyLike, SignJWT } from 'jose'
import { join } from 'node:path'
import { type JwksFetch, jwksRegistry, verifyToken } from '../implement/issuers'
import { environment, frameworkEnvFor, keySource, workloadTokensFor } from './fixtures/implement/harness'
import { deps, tables } from './relay-fixture/app'
import { AUDIENCE, CI_ISSUER, CI_JWKS, EDGE_ISSUER, EDGE_JWKS, issuersContract } from './relay-fixture/issuers'

const rsa = await generateKeyPair('RS256', { extractable: true })
const rotated = await generateKeyPair('RS256', { extractable: true })
const stranger = await generateKeyPair('RS256', { extractable: true })
const ec = await generateKeyPair('ES256', { extractable: true })

async function publicJwk(key: KeyLike, fields: Record<string, string>): Promise<JWK> {
	return { ...(await exportJWK(key)), ...fields }
}

const RSA_JWK = await publicJwk(rsa.publicKey, { kid: 'rsa-1', alg: 'RS256', use: 'sig' })
const ROTATED_JWK = await publicJwk(rotated.publicKey, { kid: 'rsa-2' })
const EC_JWK = await publicJwk(ec.publicKey, { kid: 'ec-1' })

/** An RSA key WebCrypto imports and jose refuses to verify with, as every key under 2048 bits. */
const weak = await crypto.subtle.generateKey(
	{ name: 'RSASSA-PKCS1-v1_5', modulusLength: 1024, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
	true,
	['sign', 'verify'],
)
const WEAK_RSA_JWK: JWK = { kty: 'RSA', n: (await crypto.subtle.exportKey('jwk', weak.publicKey)).n, e: 'AQAB', kid: 'weak-1' }
/** A P-256 key whose y is its x: no point of the curve. */
const OFF_CURVE_JWK: JWK = { ...EC_JWK, y: EC_JWK.x, kid: 'ec-off' }

const CI: RelayIssuerArtifact = { issuer: CI_ISSUER, jwks: CI_JWKS, algorithms: ['RS256'], maxAgeMs: 600_000 }

const T0 = Date.UTC(2026, 11, 22, 12, 0, 0)
const MINUTE = 60_000
const HOUR = 60 * MINUTE

/** The claims of a good token at `now`, with `fields` changed; an `undefined` field is left out. */
function claimsAt(now: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
	const seconds = Math.floor(now / 1000)
	const claims: Record<string, unknown> = { iss: CI_ISSUER, aud: AUDIENCE, iat: seconds, exp: seconds + 300, jti: 'run-1', sub: 'repo:acme/app' }
	for (const [name, value] of Object.entries(fields)) {
		if (value === undefined) delete claims[name]
		else claims[name] = value
	}
	return claims
}

async function sign(claims: Record<string, unknown>, options: { readonly key?: KeyLike; readonly alg?: string; readonly kid?: string } = {}) {
	return await new SignJWT(claims)
		.setProtectedHeader({ alg: options.alg ?? 'RS256', kid: options.kid ?? 'rsa-1', typ: 'JWT' })
		.sign(options.key ?? rsa.privateKey)
}

const jwksAnswer = (keys: readonly JWK[], init: ResponseInit = {}): Response => Response.json({ keys }, init)

/** A stand-in for the network: each call recorded, each answered by `answer`, which a test changes. */
function network(initial: () => Response | Promise<Response>) {
	const calls: { readonly url: string; readonly init: RequestInit }[] = []
	const state = { answer: initial }
	const fetch: JwksFetch = async (url, init) => {
		calls.push({ url, init })
		return await state.answer()
	}
	return { fetch, calls, state }
}

/** A registry over `fetch` and a clock the test moves. */
function registryAt(fetch: JwksFetch) {
	const clock = { now: T0 }
	return { registry: jwksRegistry(fetch, () => clock.now), clock }
}

describe('ctx.verify refuses every fault of a token by its reason', () => {
	const net = network(() => jwksAnswer([RSA_JWK, EC_JWK]))
	const { registry } = registryAt(net.fetch)
	const verify = (token: unknown, audience = AUDIENCE) => verifyToken(registry, CI, token, audience)

	test('a good token is accepted with its claims, frozen, until exp plus the skew', async () => {
		const claims = claimsAt(T0)
		const verdict = await verify(await sign(claims))
		expect<unknown>(verdict).toEqual({ ok: true, claims, acceptedUntil: (Math.floor(T0 / 1000) + 300) * 1000 + 30_000 })
		expect(verdict.ok && Object.isFrozen(verdict.claims)).toBe(true)
	})

	test.each<[string, () => Promise<unknown>]>([
		['no string', async () => 42],
		['empty', async () => ''],
		['two segments', async () => 'abc.def'],
		['an undecodable header', async () => 'abc.def.ghi'],
		[
			'a payload that is no object',
			async () => await new CompactSign(new TextEncoder().encode('[1,2]')).setProtectedHeader({ alg: 'RS256', kid: 'rsa-1' }).sign(rsa.privateKey),
		],
		[
			'a payload that is no JSON',
			async () => await new CompactSign(new TextEncoder().encode('not json')).setProtectedHeader({ alg: 'RS256', kid: 'rsa-1' }).sign(rsa.privateKey),
		],
		['no exp', async () => await sign(claimsAt(T0, { exp: undefined }))],
		['no iat', async () => await sign(claimsAt(T0, { iat: undefined }))],
		['an nbf that is no number', async () => await sign(claimsAt(T0, { nbf: 'soon' }))],
		['a token longer than the bound', async () => `${'a'.repeat(16 * 1024)}.b.c`],
	])('malformed: %s', async (_, token) => {
		expect(await verify(await token())).toEqual({ ok: false, reason: 'malformed' })
	})

	test('algorithm: one the issuer does not declare, none and a shared secret', async () => {
		expect(await verify(await sign(claimsAt(T0), { alg: 'ES256', key: ec.privateKey, kid: 'ec-1' }))).toEqual({ ok: false, reason: 'algorithm' })
		const unsigned = `${btoa(JSON.stringify({ alg: 'none' }))}.${btoa(JSON.stringify(claimsAt(T0)))}.`.replaceAll('=', '')
		expect(await verify(unsigned)).toEqual({ ok: false, reason: 'algorithm' })
		const hmac = await new SignJWT(claimsAt(T0)).setProtectedHeader({ alg: 'HS256', kid: 'rsa-1' }).sign(new TextEncoder().encode('x'.repeat(32)))
		expect(await verify(hmac)).toEqual({ ok: false, reason: 'algorithm' })
	})

	test('signature: another key under a known kid, and a changed payload', async () => {
		expect(await verify(await sign(claimsAt(T0), { key: stranger.privateKey }))).toEqual({ ok: false, reason: 'signature' })
		const [header, , signature] = (await sign(claimsAt(T0))).split('.')
		const forged = btoa(JSON.stringify(claimsAt(T0, { sub: 'repo:acme/other' }))).replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_')
		expect(await verify(`${header}.${forged}.${signature}`)).toEqual({ ok: false, reason: 'signature' })
	})

	test('issuer: another iss, or none', async () => {
		expect(await verify(await sign(claimsAt(T0, { iss: 'https://token.ci.example/' })))).toEqual({ ok: false, reason: 'issuer' })
		expect(await verify(await sign(claimsAt(T0, { iss: undefined })))).toEqual({ ok: false, reason: 'issuer' })
	})

	test('audience: exactly the one asked for, never a list, even one that holds it', async () => {
		expect(await verify(await sign(claimsAt(T0)), 'https://other.example')).toEqual({ ok: false, reason: 'audience' })
		expect(await verify(await sign(claimsAt(T0, { aud: [AUDIENCE] })))).toEqual({ ok: false, reason: 'audience' })
		expect(await verify(await sign(claimsAt(T0, { aud: [AUDIENCE, 'https://other.example'] })))).toEqual({ ok: false, reason: 'audience' })
		expect(await verify(await sign(claimsAt(T0, { aud: undefined })))).toEqual({ ok: false, reason: 'audience' })
	})

	test('expired once exp plus the 30 s skew has passed, not before', async () => {
		const seconds = Math.floor(T0 / 1000)
		expect(await verify(await sign(claimsAt(T0, { exp: seconds - 31 })))).toEqual({ ok: false, reason: 'expired' })
		expect((await verify(await sign(claimsAt(T0, { exp: seconds - 29 })))).ok).toBe(true)
	})

	test('not yet valid: an nbf or an iat more than the skew ahead', async () => {
		const seconds = Math.floor(T0 / 1000)
		expect(await verify(await sign(claimsAt(T0, { nbf: seconds + 31 })))).toEqual({ ok: false, reason: 'not_yet_valid' })
		expect(await verify(await sign(claimsAt(T0, { iat: seconds + 31 })))).toEqual({ ok: false, reason: 'not_yet_valid' })
		expect((await verify(await sign(claimsAt(T0, { nbf: seconds + 29, iat: seconds + 29 })))).ok).toBe(true)
	})

	test("too old: an iat further back than the issuer's maxAgeMs, a strict cutoff without the skew", async () => {
		const seconds = Math.floor(T0 / 1000)
		expect(await verify(await sign(claimsAt(T0, { iat: seconds - 601 })))).toEqual({ ok: false, reason: 'too_old' })
		expect((await verify(await sign(claimsAt(T0, { iat: seconds - 600 })))).ok).toBe(true)
		// One millisecond past maxAgeMs is too old: no skew is added.
		const later = jwksRegistry(network(() => jwksAnswer([RSA_JWK])).fetch, () => T0 + 1)
		expect(await verifyToken(later, CI, await sign(claimsAt(T0, { iat: seconds - 600 })), AUDIENCE)).toEqual({ ok: false, reason: 'too_old' })
	})

	test.each<[string, Record<string, unknown>]>([
		['an exp whose ms overflow', { exp: Number.MAX_VALUE }],
		['an exp past year 9999', { exp: 1e20 }],
		['a negative exp', { exp: -1 }],
		['an iat past year 9999', { iat: 1e20 }],
		['a negative iat', { iat: -1 }],
		['an nbf past year 9999', { nbf: 1e20 }],
		['an nbf whose ms overflow', { nbf: Number.MAX_VALUE }],
	])('malformed: %s', async (_, fields) => {
		expect(await verify(await sign(claimsAt(T0, fields)))).toEqual({ ok: false, reason: 'malformed' })
	})

	test('a fractional exp is accepted with a whole, finite acceptedUntil', async () => {
		const exp = Math.floor(T0 / 1000) + 300.4567
		const verdict = await verify(await sign(claimsAt(T0, { exp })))
		expect(verdict.ok && verdict.acceptedUntil).toBe(Math.floor(exp * 1000) + 30_000)
		expect(verdict.ok && Number.isSafeInteger(verdict.acceptedUntil)).toBe(true)
	})

	test.each<[string, unknown]>([
		['a number', 7],
		['null', null],
		['an object', { id: 'rsa-1' }],
	])('malformed: a kid that is %s', async (_, kid) => {
		const encode = (value: unknown) => base64url.encode(JSON.stringify(value))
		const token = `${encode({ alg: 'RS256', kid })}.${encode(claimsAt(T0))}.${base64url.encode('signature')}`
		expect(await verify(token)).toEqual({ ok: false, reason: 'malformed' })
	})

	test('every verification above fetched the key set once', () => {
		expect(net.calls.map((call) => call.url)).toEqual([CI_JWKS])
	})
})

describe("an issuer's key set", () => {
	test('is fetched only from the declared URL, GET, redirect manual, and held: a second token fetches nothing', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry } = registryAt(net.fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(T0)), AUDIENCE)).ok).toBe(true)
		expect((await verifyToken(registry, CI, await sign(claimsAt(T0)), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(1)
		expect(net.calls[0]?.url).toBe(CI_JWKS)
		expect(net.calls[0]?.init).toMatchObject({ method: 'GET', redirect: 'manual' })
	})

	test('an unknown kid refetches at most once a minute, and a key rotated in then verifies', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		net.state.answer = () => jwksAnswer([RSA_JWK, ROTATED_JWK])
		clock.now += 1000
		const rotatedToken = () => sign(claimsAt(clock.now), { key: rotated.privateKey, kid: 'rsa-2' })
		expect(await verifyToken(registry, CI, await rotatedToken(), AUDIENCE)).toEqual({ ok: false, reason: 'signature' })
		expect(net.calls).toHaveLength(1)
		clock.now += MINUTE
		expect((await verifyToken(registry, CI, await rotatedToken(), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(2)
		// A kid nobody issued costs one fetch a minute, however many tokens name it.
		clock.now += MINUTE
		for (let index = 0; index < 5; index += 1) {
			expect(await verifyToken(registry, CI, await sign(claimsAt(clock.now), { kid: `invented-${index}` }), AUDIENCE)).toEqual({
				ok: false,
				reason: 'signature',
			})
		}
		expect(net.calls).toHaveLength(3)
	})

	test.each<[string, () => Response]>([
		['a keyless set', () => jwksAnswer([])],
		['a set of keys of no declared algorithm', () => jwksAnswer([EC_JWK])],
		['a 500', () => new Response('down', { status: 500 })],
		['a redirect', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/jwks' } })],
		['no JSON', () => new Response('<html>', { status: 200 })],
	])('a refresh that answers %s never replaces a good set', async (_, failing) => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		net.state.answer = failing
		clock.now += HOUR + 1
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(2)
	})

	test('a set older than an hour is refreshed, so a withdrawn key stops verifying', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		net.state.answer = () => jwksAnswer([ROTATED_JWK])
		clock.now += HOUR - 1000
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		clock.now += 2000
		expect(await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).toEqual({ ok: false, reason: 'signature' })
	})

	test('while refreshes fail, a stale set verifies for at most a day past its age, then every token is unavailable', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		net.state.answer = () => new Response(null, { status: 503 })
		clock.now = T0 + HOUR + 24 * HOUR - 1000
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		clock.now = T0 + HOUR + 24 * HOUR + 1000 + MINUTE
		expect(await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).toEqual({ ok: false, reason: 'unavailable' })
		// A refresh that succeeds again restores it.
		net.state.answer = () => jwksAnswer([RSA_JWK])
		clock.now += MINUTE
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
	})

	test('by default, a set past its age whose refresh fails still verifies, within the grace', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		net.state.answer = () => new Response(null, { status: 503 })
		clock.now = T0 + HOUR + 1
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(2)
	})

	test.each<[string, () => Response | Promise<Response>]>([
		['a redirect, never followed', () => new Response(null, { status: 307, headers: { location: CI_JWKS } })],
		['a 404', () => new Response('missing', { status: 404 })],
		['a declared length over 64 KiB', () => new Response('{}', { headers: { 'content-length': String(64 * 1024 + 1) } })],
		['a body that streams past 64 KiB', () => {
			const chunk = new TextEncoder().encode(' '.repeat(16 * 1024))
			let sent = 0
			return new Response(
				new ReadableStream({
					pull(controller) {
						if (sent === 5) {
							controller.close()
							return
						}
						sent += 1
						controller.enqueue(chunk)
					},
				}),
			)
		}],
		['a transport failure', () => Promise.reject(new TypeError('connection refused to https://token.ci.example'))],
		['a set with more keys than the bound', () => jwksAnswer(Array.from({ length: 33 }, () => RSA_JWK))],
	])('with no set held, %s is unavailable', async (_, answer) => {
		const net = network(answer)
		const { registry } = registryAt(net.fetch)
		expect(await verifyToken(registry, CI, await sign(claimsAt(T0)), AUDIENCE)).toEqual({ ok: false, reason: 'unavailable' })
		expect(net.calls).toHaveLength(1)
	})

	test('keeps only keys of a declared algorithm: an ES256 issuer never verifies with an RSA key of its set', async () => {
		const net = network(() => jwksAnswer([RSA_JWK, EC_JWK]))
		const { registry } = registryAt(net.fetch)
		const edge: RelayIssuerArtifact = { issuer: EDGE_ISSUER, jwks: EDGE_JWKS, algorithms: ['ES256'], maxAgeMs: 60_000 }
		const claims = claimsAt(T0, { iss: EDGE_ISSUER })
		expect((await verifyToken(registry, edge, await sign(claims, { alg: 'ES256', key: ec.privateKey, kid: 'ec-1' }), AUDIENCE)).ok).toBe(true)
		expect(await verifyToken(registry, edge, await sign(claims), AUDIENCE)).toEqual({ ok: false, reason: 'algorithm' })
	})

	test.each<[string, () => JWK]>([
		['an RSA key under 2048 bits', () => WEAK_RSA_JWK],
		['an EC key whose point is not on P-256', () => OFF_CURVE_JWK],
		['an EC key with a short coordinate', () => ({ ...EC_JWK, x: base64url.encode(new Uint8Array(31).fill(1)) })],
	])('%s never enters the cache', async (_, unusable) => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		const both: RelayIssuerArtifact = { ...CI, algorithms: ['ES256', 'RS256'] }
		expect((await verifyToken(registry, both, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		// A refresh of only that key fails and keeps the good set.
		net.state.answer = () => jwksAnswer([{ ...unusable(), kid: 'rsa-1' }])
		clock.now += HOUR + 1
		expect((await verifyToken(registry, both, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(2)
		// With no set held, a set of only that key is no set.
		const cold = registryAt(network(() => jwksAnswer([unusable()])).fetch).registry
		expect(await verifyToken(cold, both, await sign(claimsAt(T0)), AUDIENCE)).toEqual({ ok: false, reason: 'unavailable' })
	})

	test('the weak RSA key is importable, so only the bound keeps it out', async () => {
		expect(await importJWK({ ...WEAK_RSA_JWK, alg: 'RS256' }, 'RS256')).toBeDefined()
	})

	test('with no set held, a failed fetch is not repeated within a minute; tokens meanwhile are unavailable', async () => {
		const net = network(() => new Response(null, { status: 503 }))
		const { registry, clock } = registryAt(net.fetch)
		const token = async () => await sign(claimsAt(clock.now))
		expect(await verifyToken(registry, CI, await token(), AUDIENCE)).toEqual({ ok: false, reason: 'unavailable' })
		net.state.answer = () => jwksAnswer([RSA_JWK])
		clock.now += MINUTE - 1
		expect(await verifyToken(registry, CI, await token(), AUDIENCE)).toEqual({ ok: false, reason: 'unavailable' })
		expect(net.calls).toHaveLength(1)
		clock.now += 1
		expect((await verifyToken(registry, CI, await token(), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(2)
	})

	test("a fetch that failed because its own request ended does not hold back the next request's", async () => {
		const calls: RequestInit[] = []
		const fetch: JwksFetch = async (_, init) => {
			calls.push(init)
			if (init.signal?.aborted === true) throw new DOMException('aborted', 'AbortError')
			return jwksAnswer([RSA_JWK])
		}
		const { registry } = registryAt(fetch)
		expect(await verifyToken(registry, CI, await sign(claimsAt(T0)), AUDIENCE, AbortSignal.abort())).toEqual({ ok: false, reason: 'unavailable' })
		expect((await verifyToken(registry, CI, await sign(claimsAt(T0)), AUDIENCE)).ok).toBe(true)
		expect(calls).toHaveLength(2)
	})

	test('with a set held, a refresh its own request cancelled does not hold back the next request', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		clock.now += MINUTE
		const request = new AbortController()
		// The request ends while its refresh is under way.
		net.state.answer = () => {
			request.abort()
			throw new DOMException('aborted', 'AbortError')
		}
		const rotatedToken = () => sign(claimsAt(clock.now), { key: rotated.privateKey, kid: 'rsa-2' })
		expect(await verifyToken(registry, CI, await rotatedToken(), AUDIENCE, request.signal)).toEqual({ ok: false, reason: 'unavailable' })
		net.state.answer = () => jwksAnswer([RSA_JWK, ROTATED_JWK])
		expect((await verifyToken(registry, CI, await rotatedToken(), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(3)
	})

	test("an issuer's failure stays a failure when the request is cancelled afterwards", async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		clock.now += MINUTE
		const request = new AbortController()
		// The issuer answers 503, and the request ends while its body is being discarded.
		net.state.answer = () => new Response(new ReadableStream({ cancel: () => request.abort() }), { status: 503 })
		const rotatedToken = () => sign(claimsAt(clock.now), { key: rotated.privateKey, kid: 'rsa-2' })
		expect(await verifyToken(registry, CI, await rotatedToken(), AUDIENCE, request.signal)).toEqual({ ok: false, reason: 'unavailable' })
		net.state.answer = () => jwksAnswer([RSA_JWK, ROTATED_JWK])
		expect(await verifyToken(registry, CI, await rotatedToken(), AUDIENCE)).toEqual({ ok: false, reason: 'signature' })
		expect(net.calls).toHaveLength(2)
	})

	test('a fetch past its deadline stays a failure when the request ends before the failure is read', async () => {
		const request = new AbortController()
		let mode: 'answer' | 'hang' = 'answer'
		let calls = 0
		const fetch: JwksFetch = async (_, init) => {
			calls++
			if (mode === 'answer') return jwksAnswer([RSA_JWK, ROTATED_JWK].slice(0, calls))
			// The issuer does not answer within the deadline; the request ends after it, before the fetch rejects.
			const signal = init.signal
			if (signal == null) throw new Error('the fetch carries no signal')
			await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
			request.abort()
			throw new DOMException('aborted', 'AbortError')
		}
		const { registry, clock } = registryAt(fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		clock.now += MINUTE
		mode = 'hang'
		const rotatedToken = () => sign(claimsAt(clock.now), { key: rotated.privateKey, kid: 'rsa-2' })
		expect(await verifyToken(registry, CI, await rotatedToken(), AUDIENCE, request.signal)).toEqual({ ok: false, reason: 'unavailable' })
		mode = 'answer'
		expect(await verifyToken(registry, CI, await rotatedToken(), AUDIENCE)).toEqual({ ok: false, reason: 'signature' })
		expect(calls).toBe(2)
	}, 10_000)

	test('a cancelled request with an aged set and an unknown kid fetches once', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		clock.now += HOUR + MINUTE
		const cancelled = new AbortController()
		cancelled.abort()
		const token = await sign(claimsAt(clock.now), { key: rotated.privateKey, kid: 'rsa-2' })
		expect(await verifyToken(registry, CI, token, AUDIENCE, cancelled.signal)).toEqual({ ok: false, reason: 'signature' })
		expect(net.calls).toHaveLength(2)
	})

	test('concurrent requests with no set each fetch, and an older fetch that finishes last answers the newer set', async () => {
		const answers: ((response: Response) => void)[] = []
		const calls: string[] = []
		const fetch: JwksFetch = (url) => {
			calls.push(url)
			return new Promise((resolve) => answers.push(resolve))
		}
		const { registry } = registryAt(fetch)
		const token = await sign(claimsAt(T0))
		const first = verifyToken(registry, CI, token, AUDIENCE)
		const second = verifyToken(registry, CI, token, AUDIENCE)
		while (answers.length < 2) await Bun.sleep(1)
		expect(calls).toEqual([CI_JWKS, CI_JWKS])
		// The second fetch lands first with the current key; the first, older one lands after it without that key.
		answers[1]?.(jwksAnswer([RSA_JWK]))
		expect((await second).ok).toBe(true)
		answers[0]?.(jwksAnswer([ROTATED_JWK]))
		expect((await first).ok).toBe(true)
		expect((await verifyToken(registry, CI, token, AUDIENCE)).ok).toBe(true)
		expect(calls).toHaveLength(2)
	})

	test('a key without kid is tried against each key of its algorithm', async () => {
		const net = network(() => jwksAnswer([ROTATED_JWK, { ...RSA_JWK, kid: 'rsa-1' }]))
		const { registry } = registryAt(net.fetch)
		const unkeyed = await new SignJWT(claimsAt(T0)).setProtectedHeader({ alg: 'RS256' }).sign(rsa.privateKey)
		expect((await verifyToken(registry, CI, unkeyed, AUDIENCE)).ok).toBe(true)
	})
})

describe("an issuer that declares keysUnavailable: 'refuse'", () => {
	const REFUSING: RelayIssuerArtifact = { ...CI, keysUnavailable: 'refuse' }
	const failing = () => new Response(null, { status: 503 })

	test('verifies with a set up to its age, one hour, without contacting the issuer', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		net.state.answer = failing
		clock.now = T0 + HOUR
		expect((await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(1)
	})

	test('is unavailable right past the age when the refresh fails, and while the next refresh is held back', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		net.state.answer = failing
		clock.now = T0 + HOUR + 1
		expect(await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).toEqual({ ok: false, reason: 'unavailable' })
		expect(net.calls).toHaveLength(2)
		clock.now += MINUTE - 1
		expect(await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).toEqual({ ok: false, reason: 'unavailable' })
		expect(net.calls).toHaveLength(2)
	})

	test('verifies again once a refresh succeeds', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		net.state.answer = failing
		clock.now = T0 + HOUR + 1
		expect(await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).toEqual({ ok: false, reason: 'unavailable' })
		net.state.answer = () => jwksAnswer([RSA_JWK])
		clock.now += MINUTE
		expect((await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(3)
	})

	test('shares one set with an issuer of the same URL and algorithms, each answering by its own policy', async () => {
		const net = network(() => jwksAnswer([RSA_JWK]))
		const { registry, clock } = registryAt(net.fetch)
		expect((await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(1)
		expect(registry.sources.size).toBe(1)
		net.state.answer = failing
		clock.now = T0 + HOUR + 1
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect(await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).toEqual({ ok: false, reason: 'unavailable' })
		expect(net.calls).toHaveLength(2)
		// A refresh either issuer makes serves both.
		net.state.answer = () => jwksAnswer([RSA_JWK])
		clock.now += MINUTE
		expect((await verifyToken(registry, CI, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect((await verifyToken(registry, REFUSING, await sign(claimsAt(clock.now)), AUDIENCE)).ok).toBe(true)
		expect(net.calls).toHaveLength(3)
	})
})

describe('a relay with issuers behind the test kit', () => {
	let kit: TestKit<typeof issuersContract>
	let closeDatabase: () => Promise<void>
	const net = network(() => jwksAnswer([RSA_JWK, EC_JWK]))
	let logs: ReturnType<typeof spyOn>[] = []

	beforeAll(async () => {
		const opened = await testDatabase({ migrations: join(import.meta.dir, 'relay-fixture', 'db', 'sqlite'), label: 'relay-issuers.test.ts' })
		closeDatabase = () => opened.close()
		kit = testKit(serve(issuersContract, { database: scoped(tables), deps }), { database: opened.database, jwksFetch: net.fetch })
	})

	afterAll(async () => {
		await kit.drain()
		await closeDatabase()
	})

	beforeEach(() => {
		logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => spyOn(console, level).mockImplementation(() => {}))
	})

	afterEach(() => {
		for (const log of logs) log.mockRestore()
	})

	/** Every line any console method printed during the test. */
	const printed = (): string =>
		logs.flatMap((log) => log.mock.calls.map((args: unknown[]) => args.map((arg: unknown) => String(arg)).join(' '))).join('\n')

	const call = async (path: string, token: string): Promise<unknown> => {
		const answer = await kit.fetch(path, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
		expect(answer.status).toBe(200)
		return await answer.json()
	}

	test("the handler's ctx.verify accepts a good token and answers its claims and acceptance window", async () => {
		const now = Date.now()
		const claims = claimsAt(now)
		expect(await call('/deploys/ci', await sign(claims))).toEqual({ ok: true, claims, acceptedUntil: (Math.floor(now / 1000) + 300) * 1000 + 30_000 })
		expect(net.calls.every((made) => made.url === CI_JWKS && made.init.redirect === 'manual')).toBe(true)
	})

	test('each issuer is its own: its algorithms, its iss and its maxAgeMs', async () => {
		const now = Date.now()
		const edge = (fields: Record<string, unknown>) =>
			sign(claimsAt(now, { iss: EDGE_ISSUER, ...fields }), { alg: 'ES256', key: ec.privateKey, kid: 'ec-1' })
		expect(await call('/deploys/edge', await edge({}))).toMatchObject({ ok: true })
		expect(await call('/deploys/edge', await edge({ iat: Math.floor(now / 1000) - 61 }))).toEqual({ ok: false, reason: 'too_old' })
		expect(await call('/deploys/edge', await sign(claimsAt(now)))).toEqual({ ok: false, reason: 'algorithm' })
		expect(await call('/deploys/ci', await edge({}))).toEqual({ ok: false, reason: 'algorithm' })
		expect(net.calls.map((made) => made.url).sort()).toEqual([EDGE_JWKS, CI_JWKS])
	})

	test('the exact audience: another one or a list is refused', async () => {
		const token = await sign(claimsAt(Date.now(), { aud: [AUDIENCE] }))
		expect(await call('/deploys/ci', token)).toEqual({ ok: false, reason: 'audience' })
		expect(await call(`/deploys/ci?audience=${encodeURIComponent('https://other.example')}`, await sign(claimsAt(Date.now())))).toEqual({
			ok: false,
			reason: 'audience',
		})
	})

	test('a step gets no ctx.verify, and a relay without issuers none either', async () => {
		expect(await call('/deploys/probe', 'unused')).toEqual({ verify: false })
	})

	test('no token or claim value reaches a log line, whatever the verdict', async () => {
		const now = Date.now()
		const tokens = [
			await sign(claimsAt(now, { sub: 'repo:acme/secret-subject' })),
			await sign(claimsAt(now, { sub: 'repo:acme/secret-subject' }), { key: stranger.privateKey }),
			await sign(claimsAt(now, { sub: 'repo:acme/secret-subject', exp: Math.floor(now / 1000) - 3600 })),
			'garbage.secret-subject.token',
		]
		for (const token of tokens) {
			await call('/deploys/ci', token)
		}
		const text = printed()
		for (const token of tokens) {
			expect(text).not.toContain(token)
			for (const part of token.split('.')) expect(text).not.toContain(part)
		}
		expect(text).not.toContain('secret-subject')
	})
})

describe("on Bun's own fetch, the key set request is the platform's", () => {
	let stub: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>> | undefined

	afterEach(() => {
		stub?.mockRestore()
	})

	test("a relay that declares no egress still reaches its issuer's keys", async () => {
		// Before the kit boots, so its guard wraps the stub.
		stub = spyOn(globalThis, 'fetch').mockImplementation(
			Object.assign(async () => jwksAnswer([RSA_JWK]), { preconnect: fetch.preconnect }),
		)
		const opened = await testDatabase({ migrations: join(import.meta.dir, 'relay-fixture', 'db', 'sqlite'), label: 'relay-issuers.test.ts' })
		const kit = testKit(serve(issuersContract, { database: scoped(tables), deps }), { database: opened.database })
		try {
			const answer = await kit.fetch('/deploys/ci', { method: 'POST', headers: { authorization: `Bearer ${await sign(claimsAt(Date.now()))}` } })
			expect(await answer.json()).toMatchObject({ ok: true })
			expect(stub.mock.calls.map(([input]) => String(input))).toEqual([CI_JWKS])
			expect(stub.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' })
		} finally {
			await kit.drain()
			await opened.close()
		}
	})
})

describe('boot holds the declared issuers to the approved artifact, field by field', () => {
	const application = serve(issuersContract, { database: scoped(tables), deps })
	const compiled = compileContract(issuersContract, tables)

	/** The compiled artifact with `change` applied to issuer `name` of the relay. */
	function approvedWith(name: string, change: (issuer: RelayIssuerArtifact) => RelayIssuerArtifact): ContractArtifact {
		const mount = compiled.mounts['deploys']
		if (mount?.kind !== 'relay' || mount.issuers === undefined) {
			throw new Error('the fixture relay declares no issuers')
		}
		const issuer = mount.issuers[name]
		if (issuer === undefined) {
			throw new Error(`the fixture relay declares no issuer ${name}`)
		}
		return { ...compiled, mounts: { ...compiled.mounts, deploys: { ...mount, issuers: { ...mount.issuers, [name]: change(issuer) } } } }
	}

	test.each<[string, string, (issuer: RelayIssuerArtifact) => RelayIssuerArtifact]>([
		['its iss', 'ci', (issuer) => ({ ...issuer, issuer: 'https://token.other.example' })],
		['its key set', 'ci', (issuer) => ({ ...issuer, jwks: 'https://keys.other.example/jwks' })],
		['an algorithm the default does not name', 'ci', (issuer) => ({ ...issuer, algorithms: ['ES256', 'RS256'] })],
		['its default age', 'ci', (issuer) => ({ ...issuer, maxAgeMs: 300_000 })],
		['its declared algorithms', 'edge', (issuer) => ({ ...issuer, algorithms: ['RS256'] })],
		['its declared age', 'edge', (issuer) => ({ ...issuer, maxAgeMs: 120_000 })],
		['a refusal of stale keys it does not declare', 'ci', (issuer) => ({ ...issuer, keysUnavailable: 'refuse' })],
		['no refusal of stale keys where it declares one', 'edge', ({ keysUnavailable: _, ...issuer }) => issuer],
	])('an approved issuer of the same name with another value of %s does not boot', async (_, name, change) => {
		const opened = await testDatabase({ migrations: join(import.meta.dir, 'relay-fixture', 'db', 'sqlite'), label: 'relay-issuers.test.ts' })
		try {
			const approved = approvedWith(name, change)
			const start = () =>
				boot(application, {
					environment: environment({ ...frameworkEnvFor(application), [FABRIKA_CONTRACT_DIGEST]: contractDigest(approved) }),
					iam: keySource,
					database: opened.database,
					workloadTokens: workloadTokensFor(application),
					approvedContract: encodedArtifactJson(approved),
					servesRelays: true,
				})
			expect(start).toThrow(/relay 'deploys': its issuers is not the approved one/)
		} finally {
			await opened.close()
		}
	})
})
