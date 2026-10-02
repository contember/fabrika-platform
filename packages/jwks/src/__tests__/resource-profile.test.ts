import { buildAccessClaims, buildResourceAccessClaims, RESOURCE_ACCESS_TOKEN_TYP } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { SignJWT } from 'jose'
import { TokenVerifier } from '../verifier'
import { APP, ISSUER, privateKey, PUBLIC_JWKS, signToken } from './helpers'

const resource = 'https://builder.test/mcp'

function verifier() {
	return new TokenVerifier({ issuer: ISSUER, getJwks: () => Promise.resolve(PUBLIC_JWKS) })
}

async function resourceToken(changes: Record<string, unknown> = {}, typ: string | null = RESOURCE_ACCESS_TOKEN_TYP) {
	const now = Math.floor(Date.now() / 1000)
	const claims = buildResourceAccessClaims({
		iss: ISSUER,
		app: APP,
		resource,
		subject: 'user-1',
		type: 'user',
		label: 'User',
		permissions: [],
		issuedAt: now,
		expiresAt: now + 300,
		clientId: 'https://client.test/metadata.json',
		scopes: ['builder.read'],
		tokenId: crypto.randomUUID(),
		authentication: { kind: 'oauth', clientId: 'https://client.test/metadata.json', grantId: 'grant-1', scopes: ['builder.read'], downstream: [] },
	})
	return new SignJWT({ ...claims, ...changes }).setProtectedHeader({ alg: 'ES256', kid: 'k1', ...(typ === null ? {} : { typ }) }).sign(privateKey)
}

test('verifies both the signature-bound resource audience and app coordinate', async () => {
	const token = await resourceToken()
	const valid = await verifier().verify(token, { kind: 'resource', app: APP, resource })
	expect(valid.ok).toBe(true)
	if (valid.ok) expect(valid.claims.authentication?.kind).toBe('oauth')
	expect(await verifier().verify(token, { kind: 'resource', app: 'other', resource })).toEqual({ ok: false, reason: 'invalid' })
	expect(await verifier().verify(token, { kind: 'resource', app: APP, resource: `${resource}/other` })).toEqual({ ok: false, reason: 'invalid' })
	expect(await verifier().verify(token, APP)).toEqual({ ok: false, reason: 'invalid' })
})

test('a valid signature cannot substitute native, legacy or malformed provenance for OAuth', async () => {
	for (
		const changes of [
			{ app: undefined },
			{ app: 'other' },
			{ authentication: undefined },
			{ authentication: { kind: 'legacy' } },
			{ authentication: { kind: 'session', sessionId: 'one' } },
			{ aud: [resource, APP] },
		]
	) expect(await verifier().verify(await resourceToken(changes), { kind: 'resource', app: APP, resource })).toEqual({ ok: false, reason: 'invalid' })
	expect(await verifier().verify(await signToken(), { kind: 'resource', app: APP, resource })).toEqual({ ok: false, reason: 'invalid' })
})

test('resource verification requires the signed at+jwt header and complete standard claims', async () => {
	for (const typ of [null, 'JWT', 'id_token', 'application/at+jwt']) {
		expect(await verifier().verify(await resourceToken({}, typ), { kind: 'resource', app: APP, resource })).toEqual({ ok: false, reason: 'invalid' })
	}
	for (
		const changes of [
			{ client_id: undefined },
			{ client_id: 'https://other.test/client.json' },
			{ scope: undefined },
			{ scope: 'builder.write' },
			{ jti: undefined },
			{ jti: '' },
		]
	) expect(await verifier().verify(await resourceToken(changes), { kind: 'resource', app: APP, resource })).toEqual({ ok: false, reason: 'invalid' })
	const result = await verifier().verify(await resourceToken(), { kind: 'resource', app: APP, resource })
	if (!result.ok) throw new Error('resource verification failed')
	expect(result.claims.client_id).toBe('https://client.test/metadata.json')
	expect(result.claims.scope).toBe('builder.read')
	expect(result.claims.jti).toBeTruthy()
})

test('new native readers accept legacy tokens and explicit session provenance', async () => {
	expect((await verifier().verify(await signToken(), APP)).ok).toBe(true)
	const now = Math.floor(Date.now() / 1000)
	const claims = buildAccessClaims({
		iss: ISSUER,
		app: APP,
		subject: 'user-1',
		type: 'user',
		label: null,
		permissions: [],
		issuedAt: now,
		expiresAt: now + 300,
		authentication: { kind: 'session', sessionId: 'session-1' },
	})
	const token = await new SignJWT({ ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).sign(privateKey)
	expect((await verifier().verify(token, { kind: 'app', app: APP })).ok).toBe(true)
	const explicitlyNative = await new SignJWT({ ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'k1', typ: 'JWT' }).sign(privateKey)
	expect((await verifier().verify(explicitlyNative, APP)).ok).toBe(true)
})
