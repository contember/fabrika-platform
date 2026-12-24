import { accessTokenPayload, buildAccessClaims, parseAccessClaims, type PermissionEntry, TOKEN_ALG } from '@fabrika/auth-core'
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { createLocalJWKSet, decodeProtectedHeader, exportJWK, generateKeyPair, importJWK, type JWK, jwtVerify, SignJWT } from 'jose'
import { knownDeviceCookie } from '../auth/known-device'
import { encodeFlight } from '../auth/oidc-flight'
import { ES256_INTERNAL_ACCEPTED_UNTIL, parseSigningKeys, Signer, verifyInternal } from '../signing'

const ISS = 'https://iam.test'
const perms: PermissionEntry[] = [{ action: 'project.read', scope: { type: 'project', value: 'demo' }, source: 'grant' }]

/** Generate a real ES256 keypair and return its PRIVATE jwk (with `d`), as the secret would hold. */
async function privateJwk(kid?: string) {
	const { privateKey } = await generateKeyPair(TOKEN_ALG, { extractable: true })
	const jwk = await exportJWK(privateKey)
	if (kid !== undefined) {
		jwk.kid = kid
	}
	return jwk
}

function principalClaims() {
	return buildAccessClaims({
		iss: ISS,
		app: 'example-app',
		subject: 'user-1',
		type: 'user',
		label: 'a@b.cz',
		permissions: perms,
		issuedAt: Math.floor(Date.now() / 1000),
		expiresAt: Math.floor(Date.now() / 1000) + 300,
	})
}

describe('the eight digits of a sign-in by mail', () => {
	test('follow from the attempt and the active key alone, spread over the whole range', async () => {
		const [old, next] = [await privateJwk('old'), await privateJwk('next')]
		const signer = await Signer.fromPrivateJwks([old])
		const code = await signer.emailCode('attempt-1')
		expect(code).toMatch(/^[0-9]{8}$/)
		expect(await (await Signer.fromPrivateJwks([old, next])).emailCode('attempt-1')).toBe(code)
		// A rotation ends the codes already sent, though the old key still verifies tokens.
		expect(await (await Signer.fromPrivateJwks([next, old])).emailCode('attempt-1')).not.toBe(code)

		const codes = await Promise.all(Array.from({ length: 2_000 }, (_, i) => signer.emailCode(`attempt-${i}`)))
		expect(new Set(codes).size).toBeGreaterThan(1_995)
		for (const digit of '0123456789') expect(codes.filter((value) => value.startsWith(digit)).length).toBeGreaterThan(130)
	})
})

describe('Signer.fromPrivateJwks', () => {
	test('signs a token the published JWKS verifies, round-tripping the claims', async () => {
		const jwk = await privateJwk('key-1')
		const signer = await Signer.fromPrivateJwks([jwk])

		const token = await signer.sign(accessTokenPayload(principalClaims(), 'entries'))

		// Verify EXACTLY as the SDK will: a local JWKS built from signer.jwks(), checking iss + aud.
		const localJwks = createLocalJWKSet(signer.jwks())
		const { payload } = await jwtVerify(token, localJwks, { issuer: ISS, audience: 'example-app' })

		const claims = parseAccessClaims(payload)
		expect(claims?.ptype).toBe('user')
		expect(claims?.perms).toEqual(perms)
	})

	test('jwks() publishes the public half only (no private `d`) and carries the kid', async () => {
		const signer = await Signer.fromPrivateJwks([await privateJwk('key-1')])
		const jwks = signer.jwks()
		expect(jwks.keys).toHaveLength(1)
		const [key] = jwks.keys
		expect(key?.kid).toBe('key-1')
		expect(key?.use).toBe('sig')
		expect(key && 'd' in key).toBe(false)
	})

	test('signs with the ACTIVE (index 0) key but publishes all for rotation', async () => {
		const active = await privateJwk('active')
		const next = await privateJwk('next')
		const signer = await Signer.fromPrivateJwks([active, next])

		expect(signer.jwks().keys.map((k) => k.kid)).toEqual(['active', 'next'])

		// A token verifies against the multi-key set, and its header kid is the active one.
		const token = await signer.sign(accessTokenPayload(principalClaims(), 'entries'))
		const [headerB64] = token.split('.')
		const header: unknown = JSON.parse(Buffer.from(headerB64 ?? '', 'base64url').toString())
		expect(header && typeof header === 'object' && 'kid' in header && header.kid).toBe('active')
		await jwtVerify(token, createLocalJWKSet(signer.jwks()), { issuer: ISS, audience: 'example-app' })
	})

	test('a kid is derived from the JWK thumbprint when absent', async () => {
		const signer = await Signer.fromPrivateJwks([await privateJwk()])
		expect(signer.jwks().keys[0]?.kid).toBeTruthy()
	})
})

describe('Signer.ephemeral', () => {
	test('mints a verifiable token without configured keys (local dev)', async () => {
		const signer = await Signer.ephemeral()
		const token = await signer.sign(accessTokenPayload(principalClaims(), 'entries'))
		const { payload } = await jwtVerify(token, createLocalJWKSet(signer.jwks()), { issuer: ISS, audience: 'example-app' })
		expect(parseAccessClaims(payload)?.sub).toBe('user-1')
	})
})

describe('parseSigningKeys', () => {
	test('drops unsupported members and a malformed optional kid, retaining empty coordinate strings', () => {
		expect(parseSigningKeys(JSON.stringify([{ kty: 'EC', crv: 'P-256', x: '', y: '', d: '', kid: 4, alg: 'RS256', use: 'enc', extra: true }])))
			.toEqual([{ kty: 'EC', crv: 'P-256', x: '', y: '', d: '', alg: 'ES256', use: 'sig' }])
	})

	test('empty string → no keys', () => {
		expect(parseSigningKeys('')).toEqual([])
		expect(parseSigningKeys('   ')).toEqual([])
	})

	test('parses a valid EC P-256 private JWK array', async () => {
		const jwk = await privateJwk('key-1')
		const parsed = parseSigningKeys(JSON.stringify([jwk]))
		expect(parsed).toHaveLength(1)
		expect(parsed[0]?.kid).toBe('key-1')
	})

	test('throws on non-JSON', () => {
		expect(() => parseSigningKeys('{not json')).toThrow(/not valid JSON/)
	})

	test('throws on a non-array', () => {
		expect(() => parseSigningKeys('{"kty":"EC"}')).toThrow(/must be a JSON array/)
	})

	test('throws on a non-EC / incomplete key', () => {
		expect(() => parseSigningKeys('[{"kty":"RSA","n":"x","e":"AQAB","d":"y"}]')).toThrow(/EC P-256 private JWK/)
		expect(() => parseSigningKeys('[{"kty":"EC","crv":"P-256","x":"a","y":"b"}]')).toThrow(/EC P-256 private JWK/)
	})
})

describe('internal cookies', () => {
	const AUDIENCE = 'fabrika:iam:known-device'
	const DAY_MS = 24 * 60 * 60 * 1000

	afterEach(() => {
		setSystemTime()
	})

	/** The ES256 form `signInternal` wrote before HMAC: the signing key itself, its kid in the header. */
	async function legacyInternal(jwk: JWK, ttlSeconds: number): Promise<string> {
		return new SignJWT({ sub: 'user-1', dev: 'device-1' })
			.setProtectedHeader({ alg: TOKEN_ALG, kid: jwk.kid })
			.setAudience(AUDIENCE)
			.setIssuedAt()
			.setExpirationTime(`${ttlSeconds}s`)
			.sign(await importJWK(jwk, TOKEN_ALG))
	}

	test('a new internal cookie is HMAC under the active kid, and the published keys do not verify it', async () => {
		const signer = await Signer.fromPrivateJwks([await privateJwk('active'), await privateJwk('next')])
		const token = await signer.signInternal({ sub: 'user-1' }, AUDIENCE, 60)
		expect(decodeProtectedHeader(token)).toEqual({ alg: 'HS256', kid: 'active' })
		expect((await verifyInternal(signer, token, AUDIENCE))?.sub).toBe('user-1')
		expect(await verifyInternal(signer, token, 'fabrika:iam:oidc-flight')).toBeNull()
		await expect(jwtVerify(token, createLocalJWKSet(signer.jwks()))).rejects.toThrow()
	})

	test('the known-device and OIDC flight cookies are HMAC', async () => {
		const env = { ENVIRONMENT: 'local', FABRIKA_IAM_SIGNING_KEYS: '' }
		const device = (await knownDeviceCookie(env, 'user-1')).split(';')[0]?.split('=')[1] ?? ''
		expect(decodeProtectedHeader(device).alg).toBe('HS256')
		expect(decodeProtectedHeader(await encodeFlight(env, { state: 's', verifier: 'v' })).alg).toBe('HS256')
	})

	test('the HMAC key is derived from the signing key: a restart keeps it, a rotation keeps the old one while it is listed', async () => {
		const old = await privateJwk('old')
		const rotated = await privateJwk('new')
		const token = await (await Signer.fromPrivateJwks([old])).signInternal({ sub: 'user-1' }, AUDIENCE, 60)
		expect(await verifyInternal(await Signer.fromPrivateJwks([old]), token, AUDIENCE)).not.toBeNull()
		expect(await verifyInternal(await Signer.fromPrivateJwks([rotated, old]), token, AUDIENCE)).not.toBeNull()
		expect(await verifyInternal(await Signer.fromPrivateJwks([rotated]), token, AUDIENCE)).toBeNull()
		expect(await verifyInternal(await Signer.fromPrivateJwks([{ ...rotated, kid: 'old' }]), token, AUDIENCE)).toBeNull()
	})

	test('an HMAC cookie under a key IAM does not hold is refused', async () => {
		const signer = await Signer.fromPrivateJwks([await privateJwk('active')])
		const forged = await new SignJWT({ sub: 'user-1' })
			.setProtectedHeader({ alg: 'HS256', kid: 'active' })
			.setAudience(AUDIENCE)
			.setExpirationTime('60s')
			.sign(crypto.getRandomValues(new Uint8Array(32)))
		expect(await verifyInternal(signer, forged, AUDIENCE)).toBeNull()
	})

	test('an ES256 cookie of an earlier release is accepted until the transition ends and refused after it', async () => {
		const jwk = await privateJwk('active')
		const signer = await Signer.fromPrivateJwks([jwk])
		setSystemTime(new Date(ES256_INTERNAL_ACCEPTED_UNTIL - DAY_MS))
		const legacy = await legacyInternal(jwk, 90 * 24 * 60 * 60)
		const hmac = await signer.signInternal({ sub: 'user-1' }, AUDIENCE, 90 * 24 * 60 * 60)
		expect((await verifyInternal(signer, legacy, AUDIENCE))?.['dev']).toBe('device-1')

		setSystemTime(new Date(ES256_INTERNAL_ACCEPTED_UNTIL - 1))
		expect(await verifyInternal(signer, legacy, AUDIENCE)).not.toBeNull()

		setSystemTime(new Date(ES256_INTERNAL_ACCEPTED_UNTIL))
		expect(await verifyInternal(signer, legacy, AUDIENCE)).toBeNull()
		expect(await verifyInternal(signer, hmac, AUDIENCE)).not.toBeNull()
	})

	test('an installation upgraded just before 2027-03-10 keeps its ES256 known-device cookies for their whole 90 days', async () => {
		const jwk = await privateJwk('active')
		const signer = await Signer.fromPrivateJwks([jwk])
		// The last ES256 cookie this installation issued, a minute before its upgrade at 2027-03-10T00:00Z.
		const issuedAt = Date.parse('2027-03-09T23:59:00Z')
		setSystemTime(new Date(issuedAt))
		const issuedBeforeUpgrade = await legacyInternal(jwk, 90 * 24 * 60 * 60)

		setSystemTime(new Date(issuedAt + 90 * DAY_MS - 60_000))
		expect(await verifyInternal(signer, issuedBeforeUpgrade, AUDIENCE)).not.toBeNull()
		setSystemTime(new Date(issuedAt + 90 * DAY_MS))
		expect(await verifyInternal(signer, issuedBeforeUpgrade, AUDIENCE)).toBeNull()
		expect(issuedAt + 90 * DAY_MS).toBeLessThanOrEqual(ES256_INTERNAL_ACCEPTED_UNTIL)
	})

	test('an ES256 cookie under a key IAM no longer lists is refused during the transition too', async () => {
		const retired = await privateJwk('retired')
		const signer = await Signer.fromPrivateJwks([await privateJwk('active')])
		setSystemTime(new Date(ES256_INTERNAL_ACCEPTED_UNTIL - DAY_MS))
		expect(await verifyInternal(signer, await legacyInternal(retired, 60), AUDIENCE)).toBeNull()
	})
})
