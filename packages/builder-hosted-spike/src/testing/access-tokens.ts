import { type AccessTokenParams, buildAccessClaims, type Jwks } from '@fabrika/auth-core'
import { exportJWK, generateKeyPair, SignJWT } from '../../../auth/node_modules/jose'

export async function createAccessTokenFixture() {
	const pair = await generateKeyPair('ES256', { extractable: true })
	const key = await exportJWK(pair.publicKey)
	const jwks: Jwks = { keys: [{ kty: 'EC', crv: 'P-256', x: key.x, y: key.y, kid: 'k1', alg: 'ES256', use: 'sig' }] }
	return {
		jwks,
		signingKeys: JSON.stringify([{ ...await exportJWK(pair.privateKey), kid: 'k1' }]),
		sign(input: AccessTokenParams): Promise<string> {
			return new SignJWT({ ...buildAccessClaims(input) }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).sign(pair.privateKey)
		},
	}
}

export type AccessTokenFixture = Awaited<ReturnType<typeof createAccessTokenFixture>>
