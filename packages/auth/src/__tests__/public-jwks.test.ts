import { buildAccessClaims } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { PublicJwksReader } from '../public-jwks'
import { TokenVerifier } from '../verify'

test('public endpoint needs no credential and preserves verifier caching and three states', async () => {
	const { publicKey, privateKey } = await generateKeyPair('ES256')
	const key = await exportJWK(publicKey)
	let calls = 0
	const reader = new PublicJwksReader({
		origin: 'https://iam.test/',
		fetch: async (url, init) => {
			calls++
			expect(url).toBe('https://iam.test/.well-known/jwks.json')
			expect(init.method).toBe('GET')
			expect(init.redirect).toBe('error')
			expect(init.credentials).toBe('omit')
			expect(new Headers(init.headers).has('authorization')).toBe(false)
			expect(init.signal).toBeInstanceOf(AbortSignal)
			return Response.json({ keys: [{ ...key, kid: 'test' }] })
		},
	})
	const now = Math.floor(Date.now() / 1000)
	const claims = buildAccessClaims({
		iss: reader.issuer,
		app: 'notes',
		subject: 'alice',
		type: 'user',
		label: 'Alice',
		permissions: [],
		issuedAt: now,
		expiresAt: now + 300,
	})
	const token = await new SignJWT({ ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'test' }).sign(privateKey)
	expect((await new TokenVerifier(reader, reader.issuer, 'notes').verify(token)).ok).toBe(true)
	expect(await new TokenVerifier(reader, reader.issuer, 'other-app').verify(token)).toEqual({ ok: false, reason: 'invalid' })
	expect(calls).toBe(1)
	const unavailable = new PublicJwksReader({ origin: reader.issuer, fetch: async () => new Response(null, { status: 503 }) })
	expect(await new TokenVerifier(unavailable, reader.issuer, 'notes').verify(token)).toEqual({ ok: false, reason: 'unavailable' })
})

test('malformed, oversized and redirect responses fail without echoing transport errors', async () => {
	for (
		const response of [
			Response.json({ keys: [{ kty: 42 }] }),
			Response.json({ keys: [{ kty: 'EC', kid: 42 }] }),
			Response.json({ keys: null }),
			new Response('not json'),
			Response.json({ keys: [], padding: 'x'.repeat(65_536) }),
			new Response(null, { status: 302, headers: { location: 'https://other.test' } }),
		]
	) {
		const reader = new PublicJwksReader({ origin: 'https://iam.test', fetch: async () => response })
		await expect(reader.getJwks()).rejects.toThrow('IAM public key set unavailable')
	}
	const reader = new PublicJwksReader({
		origin: 'https://iam.test',
		fetch: async () => {
			throw new Error('transport secret')
		},
	})
	await expect(reader.getJwks()).rejects.toThrow('IAM public key set unavailable')
	for (
		const origin of [
			'invalid-sensitive-origin',
			'file:///tmp/keys',
			'https://user:password@iam.test',
			'https://iam.test/path',
			'https://iam.test?keys=1',
		]
	) {
		expect(() => new PublicJwksReader({ origin })).toThrow('IAM issuer must be an HTTP(S) origin')
	}
})

test('a stalled response body is aborted by the request deadline', async () => {
	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch: () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{'))
					},
				}),
			),
	})
	try {
		await expect(new PublicJwksReader({ origin: server.url.origin, timeoutMs: 50 }).getJwks()).rejects.toThrow('IAM public key set unavailable')
	} finally {
		await server.stop(true)
	}
})
