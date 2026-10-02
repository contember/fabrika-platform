import { buildResourceAccessClaims, nativeDelegationClientId, PROXY_TOKEN_HEADER, RESOURCE_ACCESS_TOKEN_TYP } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { anonymousContext, createIam } from '../iam'
import { IamRpcStub } from './stub'

test('SDK exposes signed per-action pairs while preserving native flat permission semantics', async () => {
	const keys = await generateKeyPair('ES256')
	const key = await exportJWK(keys.publicKey)
	const action = 'builder.deploy'
	const now = Math.floor(Date.now() / 1000)
	const targets = [{ action, target: { appId: 'A', env: 'stage' } }, { action, target: { appId: 'B', env: 'prod' } }]
	const claims = buildResourceAccessClaims({
		iss: 'https://iam.test',
		app: 'control',
		resource: 'https://control.test/builder',
		subject: 'machine-1',
		type: 'service',
		label: 'Builder',
		permissions: [
			{ action, scope: { type: 'app', value: 'A' }, source: 'grant' },
			{ action, scope: { type: 'app', value: 'B' }, source: 'grant' },
			{ action, scope: { type: 'env', value: 'stage' }, source: 'grant' },
			{ action, scope: { type: 'env', value: 'prod' }, source: 'grant' },
		],
		issuedAt: now,
		expiresAt: now + 300,
		clientId: nativeDelegationClientId('builder'),
		scopes: [action],
		tokenId: crypto.randomUUID(),
		authentication: { kind: 'delegation', delegationId: 'd', sourceApp: 'builder', source: { kind: 'credential', credentialId: 'k' }, targets },
	})
	const token = await new SignJWT({ ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'k', typ: RESOURCE_ACCESS_TOKEN_TYP }).sign(keys.privateKey)
	const iam = createIam({
		IAM: new IamRpcStub({ jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: key.x, y: key.y, kid: 'k', alg: 'ES256' }] } }),
		FABRIKA_IAM_ISSUER: 'https://iam.test',
		FABRIKA_APP_ID: 'control',
	}, { tokenAudience: { kind: 'resource', app: 'control', resource: claims.aud } })
	const result = await iam.authenticate(new Request(claims.aud, { headers: { [PROXY_TOKEN_HEADER]: token } }))
	if (!result.ok) throw new Error('expected verified delegation')
	expect(result.context.delegationTargets).toEqual(targets)
	expect(result.context.can(action, { type: 'env', value: 'prod' })).toBe(true)
	expect(result.context.canDelegateTo(action, { appId: 'B', env: 'prod' })).toBe(true)
	expect(result.context.canDelegateTo(action, { appId: 'A', env: 'prod' })).toBe(false)
	expect(result.context.canDelegateTo(action, { appId: 'B', env: 'stage' })).toBe(false)
	expect(anonymousContext().canDelegateTo(action, { appId: 'B', env: 'prod' })).toBe(false)
})
