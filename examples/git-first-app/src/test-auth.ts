import { PublicJwksReader, TokenVerifier } from '@fabrika/auth'
import { buildAccessClaims } from '@fabrika/auth-core'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

export async function testIdentity() {
	const issuer = 'https://iam.example.test'
	const app = 'git-first-notes'
	const { privateKey, publicKey } = await generateKeyPair('ES256')
	const key = await exportJWK(publicKey)
	const reader = new PublicJwksReader({
		origin: issuer,
		fetch: async () => Response.json({ keys: [{ ...key, kid: 'test', alg: 'ES256', use: 'sig' }] }),
	})
	return {
		verifier: new TokenVerifier(reader, issuer, app),
		async token(owner: string, options: { app?: string; expiresAt?: number; write?: boolean } = {}) {
			const now = Math.floor(Date.now() / 1000)
			const actions = options.write === false ? ['notes.read'] : ['notes.read', 'notes.write']
			const claims = buildAccessClaims({
				iss: issuer,
				app: options.app ?? app,
				subject: owner,
				type: 'user',
				label: owner,
				permissions: actions.map(action => ({ action, scope: null, source: 'grant' })),
				issuedAt: now - 10,
				expiresAt: options.expiresAt ?? now + 300,
			})
			return new SignJWT({ ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'test' }).sign(privateKey)
		},
	}
}
