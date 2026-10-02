import { describe, expect, test } from 'bun:test'
import { parseAuthenticationProvenance } from '../authentication'
import { parseDelegateAccessInput, parseDelegateAccessResult } from '../delegation'
import { accessClaimsAuthentication, buildAccessClaims, buildResourceAccessClaims, parseAccessClaims } from '../token'

const params = {
	iss: 'https://iam.test',
	app: 'builder',
	subject: 'user-1',
	label: 'User',
	permissions: [{ action: 'project.read', scope: { type: 'project', value: 'one' }, source: 'grant' }],
	issuedAt: 100,
	expiresAt: 400,
}

describe('authentication provenance', () => {
	test('legacy user identity never establishes an interactive session', () => {
		const claims = buildAccessClaims({ ...params, type: 'user', permissions: [] })
		const parsed = parseAccessClaims(claims)
		if (parsed === null) throw new Error('legacy claims rejected')
		expect(accessClaimsAuthentication(parsed)).toEqual({ kind: 'legacy' })
		expect(claims.authentication).toBeUndefined()
	})

	test('recognized kinds require their complete evidence and reject unrelated fields', () => {
		for (
			const value of [
				{ kind: 'session' },
				{ kind: 'credential', credentialId: '' },
				{ kind: 'oauth', clientId: 'native' },
				{ kind: 'capability', tokenId: 1 },
				{ kind: 'legacy', sessionId: 'pretend' },
				{ kind: 'session', sessionId: 'one', clientId: 'confused' },
				{ kind: 'interactive' },
				null,
			]
		) expect(parseAuthenticationProvenance(value)).toBeNull()
		expect(parseAuthenticationProvenance({ kind: 'credential', credentialId: 'key-1' })).toEqual({ kind: 'credential', credentialId: 'key-1' })
	})

	test('present malformed provenance cannot fall back to legacy', () => {
		const claims = buildAccessClaims({ ...params, permissions: [] })
		for (const authentication of [null, {}, { kind: 'session' }, { kind: 'oauth', scopes: [] }]) {
			expect(parseAccessClaims({ ...claims, authentication })).toBeNull()
		}
		expect(parseAccessClaims({ ...claims, authentication: { kind: 'session', sessionId: 's' }, app: 'builder' })).toBeNull()
	})

	test('OAuth requires a user, signed app, exact resource URI and complete client/grant/scopes', () => {
		const claims = buildResourceAccessClaims({
			...params,
			permissions: [],
			type: 'user',
			resource: 'https://builder.test/mcp',
			clientId: 'https://client.test/metadata.json',
			scopes: ['builder.read'],
			tokenId: 'access-1',
			authentication: { kind: 'oauth', clientId: 'https://client.test/metadata.json', grantId: 'g', scopes: ['builder.read'], downstream: [] },
		})
		expect(parseAccessClaims(JSON.parse(JSON.stringify(claims)))).toEqual(claims)
		for (
			const changes of [
				{ app: undefined },
				{ app: '' },
				{ aud: 'builder' },
				{ aud: 'https://builder.test/mcp#fragment' },
				{ aud: 'http://builder.test/mcp' },
				{ ptype: 'service' },
				{ iat: 1.5 },
				{ exp: 100 },
				{ authentication: { kind: 'oauth', clientId: 'https://client.test/metadata.json', grantId: 'g', scopes: ['duplicate', 'duplicate'] } },
			]
		) expect(parseAccessClaims({ ...claims, ...changes })).toBeNull()
	})

	test('capabilities and legacy tokens cannot become downstream delegation provenance', () => {
		for (const source of [{ kind: 'legacy' }, { kind: 'capability', tokenId: 'share' }, { kind: 'delegation' }]) {
			expect(parseAuthenticationProvenance({ kind: 'delegation', delegationId: 'd', sourceApp: 'builder', source })).toBeNull()
		}
	})

	test('delegation claims retain source identity but require a scoped downstream permission snapshot', () => {
		const claims = buildResourceAccessClaims({
			...params,
			app: 'control',
			type: 'user',
			permissions: [{ action: 'builder.pr.create', scope: { type: 'project', value: 'one' }, source: 'grant' }],
			resource: 'https://control.test/builder',
			clientId: 'fabrika:builder',
			scopes: ['builder.pr.create'],
			tokenId: 'delegated-access-1',
			authentication: {
				kind: 'delegation',
				delegationId: 'd',
				sourceApp: 'builder',
				source: { kind: 'session', sessionId: 's' },
				targets: [{ action: 'builder.pr.create', target: { appId: 'one', env: 'stage' } }],
			},
		})
		expect(parseAccessClaims(claims)).toEqual(claims)
		for (
			const changes of [
				{ ptype: undefined },
				{ ptype: 'service' },
				{ app: 'builder' },
				{ perms: [] },
				{ perms: [{ action: '*', scope: { type: 'project', value: 'one' }, source: 'grant' }] },
				{ perms: [{ action: 'builder.pr.create', scope: null, source: 'grant' }] },
			]
		) expect(parseAccessClaims({ ...claims, ...changes })).toBeNull()
	})
})

describe('IAM-owned scoped delegation input', () => {
	const input = {
		sourceApp: 'builder',
		credential: 'signed-builder-token',
		targetApp: 'control',
		resource: 'https://control.test/builder',
		permissions: [{ action: 'builder.pr.create', scope: { type: 'project', value: 'one' } }],
		targets: [{ action: 'builder.pr.create', target: { appId: 'one', env: 'stage' } }],
		requestId: 'request-1',
	}

	test('preserves exact target and permission coordinates', () => {
		expect(parseDelegateAccessInput(input)).toEqual(input)
	})

	test('rejects globals, wildcard authority, same-app and incomplete targets', () => {
		for (
			const changes of [
				{ permissions: [] },
				{ permissions: [{ action: '*', scope: { type: 'project', value: 'one' } }] },
				{ permissions: [{ action: 'builder.pr.create', scope: null }] },
				{ targetApp: 'builder' },
				{ resource: 'control' },
				{ credential: '' },
				{ permissions: [{ action: 'builder.pr.create', scope: { type: 'project', value: '' } }] },
			]
		) expect(parseDelegateAccessInput({ ...input, ...changes })).toBeNull()
	})

	test('transport results reject malformed success and unknown denials', () => {
		expect(parseDelegateAccessResult({ ok: true, token: 'jwt', expiresAt: 400, delegationId: 'd' })).not.toBeNull()
		expect(parseDelegateAccessResult({ ok: false, reason: 'authority_lost' })).toEqual({ ok: false, reason: 'authority_lost' })
		for (
			const value of [
				{ ok: true, token: 'jwt', expiresAt: '400', delegationId: 'd' },
				{ ok: true, token: 'jwt', expiresAt: 400 },
				{ ok: true, token: '', expiresAt: 400, delegationId: 'd' },
				{ ok: false, reason: 'unknown' },
				{ ok: 'true' },
			]
		) expect(parseDelegateAccessResult(value)).toBeNull()
	})
})
